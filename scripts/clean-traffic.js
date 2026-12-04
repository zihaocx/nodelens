#!/usr/bin/env node
/* 清理异常流量增量（同一 token 被多台机器/多个 agent 进程交替上报时，
   服务端差分会把两台机器的累计值差当成一次流量，产生 TB 级假数据）。

   用法：
     node scripts/clean-traffic.js            # 只看有多少异常行，不修改
     node scripts/clean-traffic.js --apply    # 删除异常行，并按 metrics 重建日聚合

   环境变量：
     DATA_DIR     数据目录，默认 ../data
     LIMIT_BYTES  单条样本的增量上限，超过即视为异常，默认 1 GiB */
const path = require('node:path');

const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const LIMIT = Math.max(1, Number(process.env.LIMIT_BYTES || 1024 ** 3));
const APPLY = process.argv.includes('--apply');
const file = path.join(DATA_DIR, 'nodelens.db');

const gb = (n) => (Number(n || 0) / 1024 ** 3).toFixed(2) + ' GB';

if (!require('node:fs').existsSync(file)) {
  console.error(`找不到数据库：${file}`);
  process.exit(1);
}

const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode = WAL');

const since = Math.floor(Date.now() / 1000) - 30 * 86400;
const sum30 = () => db.prepare('SELECT COALESCE(SUM(rx_bytes),0) AS rx, COALESCE(SUM(tx_bytes),0) AS tx FROM metrics WHERE ts >= ?').get(since);

const before = sum30();
const bad = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(rx_bytes),0) AS rx, COALESCE(SUM(tx_bytes),0) AS tx FROM metrics WHERE rx_bytes > ? OR tx_bytes > ?').get(LIMIT, LIMIT);
const byNode = db.prepare(`SELECT node_id, COUNT(*) AS c, COALESCE(SUM(rx_bytes + tx_bytes),0) AS bytes
  FROM metrics WHERE rx_bytes > ? OR tx_bytes > ? GROUP BY node_id ORDER BY bytes DESC`).all(LIMIT, LIMIT);

console.log(`数据目录：${DATA_DIR}`);
console.log(`近 30 天流量：下行 ${gb(before.rx)}，上行 ${gb(before.tx)}，合计 ${gb(Number(before.rx) + Number(before.tx))}`);
console.log(`异常样本（单条增量 > ${gb(LIMIT)}）：${bad.c} 行，占下行 ${gb(bad.rx)}、上行 ${gb(bad.tx)}`);
for (const r of byNode) console.log(`  节点 #${r.node_id}：${r.c} 行，${gb(r.bytes)}`);

if (!bad.c) { console.log('没有需要清理的样本。'); process.exit(0); }
if (!APPLY) { console.log('这是预览。加上 --apply 才会删除并重建日聚合。'); process.exit(0); }

db.exec('BEGIN');
db.prepare('DELETE FROM metrics WHERE rx_bytes > ? OR tx_bytes > ?').run(LIMIT, LIMIT);
/* 日聚合里已经累计过这些假流量，直接按 metrics 全量重建更干净 */
db.exec('DELETE FROM metrics_daily');
db.exec(`INSERT INTO metrics_daily(node_id, day, sum_cpu, sum_mem, sum_disk, rx_bytes, tx_bytes, samples)
  SELECT node_id, CAST(ts / 86400 AS INTEGER) * 86400 AS day,
         SUM(cpu), SUM(mem_used_kb), SUM(disk_used_kb), SUM(rx_bytes), SUM(tx_bytes), COUNT(*)
  FROM metrics GROUP BY node_id, day`);
db.exec('COMMIT');

const after = sum30();
console.log(`清理完成。近 30 天流量：下行 ${gb(after.rx)}，上行 ${gb(after.tx)}，合计 ${gb(Number(after.rx) + Number(after.tx))}`);
