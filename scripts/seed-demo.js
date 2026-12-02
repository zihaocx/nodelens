'use strict';
/* 演示数据生成器：给已有节点补一段真实感的历史曲线（仅用于本地预览/截图）
 * 用法：
 *   node scripts/seed-demo.js --db data/nodelens.db --node 1 --hours 24
 *   node scripts/seed-demo.js --node HK-HKG-01 --days 30   # 再造 30 天日聚合
 * 注意：会写入真实数据表，正式环境请勿使用。 */

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const getArg = (k, def) => {
  const i = args.indexOf('--' + k);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const DB = path.resolve(getArg('db', path.join(__dirname, '..', 'data', 'nodelens.db')));
const HOURS = Number(getArg('hours', 24));
const DAYS = Number(getArg('days', 30));
const NODE_REF = getArg('node', '1');

const db = new DatabaseSync(DB);
db.exec('PRAGMA journal_mode = WAL');

const node = /^\d+$/.test(NODE_REF)
  ? db.prepare('SELECT * FROM nodes WHERE id = ?').get(Number(NODE_REF))
  : db.prepare('SELECT * FROM nodes WHERE name = ?').get(NODE_REF);
if (!node) {
  console.error(`找不到节点 ${NODE_REF}，先在后台建一个再跑本脚本`);
  process.exit(1);
}

/* 可复现的伪随机 */
let seed = 20261202;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const gauss = () => {
  const u = Math.max(1e-9, rnd()), v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

const NET_NAMES = ['电信', '联通', '移动', '国际'];
const NET_BASE = { 电信: 34, 联通: 47, 移动: 61, 国际: 16 };
const NET_JIT = { 电信: 6, 联通: 9, 移动: 13, 国际: 4 };

const MEM_TOTAL = Math.max(1, node.mem_total_kb || 2 * 1024 * 1024);
const DISK_TOTAL = Math.max(1, node.disk_total_kb || 30 * 1024 * 1024);
const now = Math.floor(Date.now() / 1000);

const insMetric = db.prepare(`INSERT INTO metrics(node_id, ts, cpu, load1, load5, load15, mem_used_kb, swap_used_kb,
    disk_used_kb, net_rx_bps, net_tx_bps, rx_bytes, tx_bytes, uptime_s)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(node_id, ts) DO NOTHING`);
const insLat = db.prepare(`INSERT INTO latency(node_id, ts, net, lat_min, lat_avg, lat_max) VALUES(?,?,?,?,?,?)
  ON CONFLICT(node_id, ts, net) DO NOTHING`);
const insDaily = db.prepare(`INSERT INTO metrics_daily(node_id, day, sum_cpu, sum_mem, sum_disk, rx_bytes, tx_bytes, samples)
  VALUES(?,?,?,?,?,?,?,1)
  ON CONFLICT(node_id, day) DO UPDATE SET sum_cpu = sum_cpu + excluded.sum_cpu, sum_mem = sum_mem + excluded.sum_mem,
    sum_disk = sum_disk + excluded.sum_disk, rx_bytes = rx_bytes + excluded.rx_bytes,
    tx_bytes = tx_bytes + excluded.tx_bytes, samples = samples + 1`);
const insProbe = db.prepare(`INSERT INTO probe_latency(node_id, probe_id, ts, lat_min, lat_avg, lat_max) VALUES(?,?,?,?,?,?)
  ON CONFLICT(node_id, probe_id, ts) DO UPDATE SET lat_min = excluded.lat_min,
    lat_avg = excluded.lat_avg, lat_max = excluded.lat_max`);

/* 自定义探针：按 host 散列出一个稳定的基准延迟 */
const probes = db.prepare('SELECT * FROM probes ORDER BY sort ASC, id ASC').all();
const hashOf = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 9973, 7);
const probeBase = probes.map((p) => ({ p, base: 8 + (hashOf(p.host) % 46) + (p.type === 'tcp' ? 4 : 0) }));

let rxCounter = 8 * 1024 ** 3;   // 假装网卡累计计数
let txCounter = 2 * 1024 ** 3;

db.exec('BEGIN');
try {
  /* ---- 最近 HOURS 小时，每分钟一个点 ---- */
  const step = 60;
  const start = now - HOURS * 3600;
  for (let ts = start; ts <= now; ts += step) {
    const h = new Date(ts * 1000).getHours() + new Date(ts * 1000).getMinutes() / 60;
    const dayPhase = Math.sin((h / 24) * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5; // 白天高夜间低
    const spike = rnd() > 0.985 ? 22 + rnd() * 45 : 0;                          // 偶发尖峰
    const cpu = Math.max(1, Math.min(99, 8 + dayPhase * 26 + gauss() * 4 + spike));
    const load1 = Math.max(0, (cpu / 100) * (node.cpu_cores || 2) * (0.9 + rnd() * 0.3));
    const memUsed = Math.min(MEM_TOTAL * 0.92, MEM_TOTAL * (0.22 + dayPhase * 0.16) + Math.abs(gauss()) * MEM_TOTAL * 0.01);
    const diskUsed = Math.min(DISK_TOTAL * 0.9, DISK_TOTAL * 0.12 + (ts - start) * 40 + Math.abs(gauss()) * 1024 * 40);
    const rx = Math.max(0, 40 + dayPhase * 260 + Math.abs(gauss()) * 90);        // KB/s
    const tx = Math.max(0, 12 + dayPhase * 70 + Math.abs(gauss()) * 30);
    const rxBytes = Math.round(rx * 1024 * step);
    const txBytes = Math.round(tx * 1024 * step);
    rxCounter += rxBytes;
    txCounter += txBytes;

    insMetric.run(node.id, ts, +cpu.toFixed(2), +load1.toFixed(3), +(load1 * 0.85).toFixed(3), +(load1 * 0.7).toFixed(3),
      Math.round(memUsed), rnd() > 0.97 ? Math.round(256 * 1024 * rnd()) : 0, Math.round(diskUsed),
      Math.round(rx * 1024 * 8), Math.round(tx * 1024 * 8), rxBytes, txBytes,
      Math.round(86400 * 3 + (ts - start)));

    /* 延迟：5 分钟一个点 */
    if ((ts - start) % 300 === 0) {
      for (const net of NET_NAMES) {
        const base = NET_BASE[net] * (1 + 0.12 * Math.sin((ts / 3600) * Math.PI * 2 / 24));
        const jit = NET_JIT[net];
        const min = Math.max(1, base - jit * 0.5 + gauss() * jit * 0.15);
        const avg = Math.max(min + 0.4, base + gauss() * jit * 0.35);
        const max = Math.max(avg + 0.8, avg + Math.abs(gauss()) * jit * 0.9);
        insLat.run(node.id, ts, net, +min.toFixed(1), +avg.toFixed(1), +max.toFixed(1));
      }
      /* 自定义探针：5 分钟一个点，偶发超时留空 */
      for (const { p, base } of probeBase) {
        const wave = 1 + 0.18 * Math.sin((ts / 3600) * Math.PI * 2 / 24 + (p.id % 5));
        const mid = Math.max(1, base * wave + gauss() * base * 0.12);
        if (rnd() > 0.993) {
          insProbe.run(node.id, p.id, ts, null, null, null);
        } else {
          const mn = Math.max(0.6, mid * (0.84 + rnd() * 0.08));
          const mx = mid * (1.14 + rnd() * 0.22);
          insProbe.run(node.id, p.id, ts, +mn.toFixed(1), +mid.toFixed(1), +mx.toFixed(1));
        }
      }
    }
  }

  /* ---- 最近 DAYS 天：日聚合（供 1M / 1Y 视图与流量统计） ---- */
  const today = Math.floor(now / 86400) * 86400;
  for (let d = DAYS; d >= 1; d--) {
    const day = today - d * 86400;
    const samples = 24 * 60;
    const sumCpu = samples * (18 + rnd() * 12);
    const sumMem = samples * MEM_TOTAL * (0.3 + rnd() * 0.08);
    const sumDisk = samples * DISK_TOTAL * 0.15;
    const rx = Math.round(samples * (60 + rnd() * 240) * 1024);
    const tx = Math.round(samples * (18 + rnd() * 60) * 1024);
    insDaily.run(node.id, day, sumCpu, Math.round(sumMem), Math.round(sumDisk), rx, tx);
  }

  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('写入失败:', e.message);
  process.exit(1);
}

console.log(`已为节点 #${node.id} (${node.name}) 生成 ${HOURS} 小时明细 + ${DAYS} 天日聚合`);
