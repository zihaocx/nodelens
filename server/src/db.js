'use strict';
/* NodeLens · SQLite 数据层（零依赖，使用 Node 内置 node:sqlite） */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'nodelens.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  os TEXT DEFAULT '',
  kernel TEXT DEFAULT '',
  virt TEXT DEFAULT '',
  cpu_model TEXT DEFAULT '',
  cpu_cores INTEGER DEFAULT 0,
  mem_total_kb INTEGER DEFAULT 0,
  disk_total_kb INTEGER DEFAULT 0,
  ip4 TEXT DEFAULT '',
  ip6 TEXT DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL DEFAULT 0,
  agent_version TEXT NOT NULL DEFAULT '',
  update_requested INTEGER NOT NULL DEFAULT 0,
  update_requested_at INTEGER NOT NULL DEFAULT 0,
  /* 流量差分水位线落库：服务重启后继续按上次累计值计费，待补记余量不丢 */
  last_rx_total INTEGER NOT NULL DEFAULT 0,
  last_tx_total INTEGER NOT NULL DEFAULT 0,
  last_rx_wm INTEGER NOT NULL DEFAULT 0,
  last_tx_wm INTEGER NOT NULL DEFAULT 0,
  last_ingest_ts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS metrics (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  cpu REAL NOT NULL DEFAULT 0,
  load1 REAL DEFAULT 0,
  load5 REAL DEFAULT 0,
  load15 REAL DEFAULT 0,
  mem_used_kb INTEGER DEFAULT 0,
  swap_used_kb INTEGER DEFAULT 0,
  disk_used_kb INTEGER DEFAULT 0,
  net_rx_bps INTEGER DEFAULT 0,
  net_tx_bps INTEGER DEFAULT 0,
  rx_bytes INTEGER DEFAULT 0,
  tx_bytes INTEGER DEFAULT 0,
  uptime_s INTEGER DEFAULT 0,
  PRIMARY KEY (node_id, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_metrics_ts ON metrics(ts);

/* 每小时样本数：数据可信度诊断的 30 天覆盖率用，避免每次扫描原始明细
 * metrics 的增删通过下方触发器实时维护（同一秒重复上报覆盖时不重复计数） */
CREATE TABLE IF NOT EXISTS metrics_hours (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  samples INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, hour)
) WITHOUT ROWID;

/* 流量防呆事件台账：分批补记(defer) / 计数器归零(reset) / 疑似共用 token(shared) */
CREATE TABLE IF NOT EXISTS traffic_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_traffic_events_node_ts ON traffic_events(node_id, ts);
CREATE INDEX IF NOT EXISTS idx_traffic_events_ts ON traffic_events(ts);

CREATE TABLE IF NOT EXISTS latency (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  net TEXT NOT NULL,
  lat_min REAL,
  lat_avg REAL,
  lat_max REAL,
  PRIMARY KEY (node_id, ts, net)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS metrics_daily (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  sum_cpu REAL NOT NULL DEFAULT 0,
  sum_mem REAL NOT NULL DEFAULT 0,
  sum_disk REAL NOT NULL DEFAULT 0,
  rx_bytes INTEGER NOT NULL DEFAULT 0,
  tx_bytes INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, day)
) WITHOUT ROWID;

/* 自定义探针：管理员定义目标，所有节点都会对它做探测（icmp / tcp） */
CREATE TABLE IF NOT EXISTS probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'icmp',
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

/* 每个节点对每个探针的探测结果；三列都 NULL 表示这一轮探测失败/超时 */
CREATE TABLE IF NOT EXISTS probe_latency (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  probe_id INTEGER NOT NULL REFERENCES probes(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  lat_min REAL,
  lat_avg REAL,
  lat_max REAL,
  PRIMARY KEY (node_id, probe_id, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_probe_latency_ts ON probe_latency(ts);

/* Telegram 告警：每节点每规则的当前状态（持续计时/上次发送）与最近通知记录。
 * alert_state 随节点删除级联清理；alert_log 保留节点名快照，供后台查看最近发送结果。 */
CREATE TABLE IF NOT EXISTS alert_state (
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  rule TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  since INTEGER NOT NULL DEFAULT 0,
  fired_at INTEGER NOT NULL DEFAULT 0,
  tried_at INTEGER NOT NULL DEFAULT 0,
  value REAL,
  PRIMARY KEY (node_id, rule)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  node_id INTEGER,
  node_name TEXT NOT NULL DEFAULT '',
  rule TEXT NOT NULL,
  action TEXT NOT NULL,
  value REAL,
  status TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_alert_log_ts ON alert_log(ts);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

/* ---------------- settings ---------------- */
/* 旧库迁移：probe_latency 早期版本只有单列 latency，补齐 min/avg/max */
{
  const cols = db.prepare('PRAGMA table_info(probe_latency)').all().map((c) => c.name);
  if (cols.length && !cols.includes('lat_min')) {
    db.exec('ALTER TABLE probe_latency ADD COLUMN lat_min REAL');
    db.exec('ALTER TABLE probe_latency ADD COLUMN lat_avg REAL');
    db.exec('ALTER TABLE probe_latency ADD COLUMN lat_max REAL');
    if (cols.includes('latency')) {
      db.exec('UPDATE probe_latency SET lat_min = latency, lat_avg = latency, lat_max = latency');
    }
  }
}

/* 旧库迁移：nodes 增加 country（手动指定的国家代码，空表示按名字自动推断） */
{
  const cols = db.prepare('PRAGMA table_info(nodes)').all().map((c) => c.name);
  if (cols.length && !cols.includes('country')) db.exec("ALTER TABLE nodes ADD COLUMN country TEXT NOT NULL DEFAULT ''");
  if (cols.length && !cols.includes('timezone')) db.exec("ALTER TABLE nodes ADD COLUMN timezone TEXT NOT NULL DEFAULT ''");
  if (cols.length && !cols.includes('agent_version')) db.exec("ALTER TABLE nodes ADD COLUMN agent_version TEXT NOT NULL DEFAULT ''");
  if (cols.length && !cols.includes('update_requested')) db.exec('ALTER TABLE nodes ADD COLUMN update_requested INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('update_requested_at')) db.exec('ALTER TABLE nodes ADD COLUMN update_requested_at INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('last_rx_total')) db.exec('ALTER TABLE nodes ADD COLUMN last_rx_total INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('last_tx_total')) db.exec('ALTER TABLE nodes ADD COLUMN last_tx_total INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('last_rx_wm')) db.exec('ALTER TABLE nodes ADD COLUMN last_rx_wm INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('last_tx_wm')) db.exec('ALTER TABLE nodes ADD COLUMN last_tx_wm INTEGER NOT NULL DEFAULT 0');
  if (cols.length && !cols.includes('last_ingest_ts')) db.exec('ALTER TABLE nodes ADD COLUMN last_ingest_ts INTEGER NOT NULL DEFAULT 0');
}
/* metrics_hours 旧库升级：补 samples 列；空表（极早版本没有该表）或刚补列时从 metrics 一次性回填。
 * 新库此时还没有指标，不会进入回填。触发器必须在回填之后创建，避免重复计数。 */
{
  const hasMetrics = db.prepare('SELECT 1 AS x FROM metrics LIMIT 1').get();
  const hourCols = db.prepare('PRAGMA table_info(metrics_hours)').all().map((c) => c.name);
  const addedSamples = !hourCols.includes('samples');
  if (addedSamples) db.exec('ALTER TABLE metrics_hours ADD COLUMN samples INTEGER NOT NULL DEFAULT 0');
  const hourRows = db.prepare('SELECT COUNT(*) AS c FROM metrics_hours').get().c;
  if (hasMetrics && (addedSamples || !hourRows)) {
    db.exec('DELETE FROM metrics_hours');
    db.exec(`INSERT INTO metrics_hours(node_id, hour, samples)
      SELECT node_id, CAST(ts / 3600 AS INTEGER), COUNT(*) FROM metrics
      GROUP BY node_id, CAST(ts / 3600 AS INTEGER)`);
  }
}
db.exec(`
CREATE TRIGGER IF NOT EXISTS trg_metrics_hour_ins AFTER INSERT ON metrics BEGIN
  INSERT INTO metrics_hours(node_id, hour, samples) VALUES (NEW.node_id, CAST(NEW.ts / 3600 AS INTEGER), 1)
  ON CONFLICT(node_id, hour) DO UPDATE SET samples = samples + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_metrics_hour_del AFTER DELETE ON metrics BEGIN
  UPDATE metrics_hours SET samples = samples - 1
    WHERE node_id = OLD.node_id AND hour = CAST(OLD.ts / 3600 AS INTEGER);
  DELETE FROM metrics_hours
    WHERE node_id = OLD.node_id AND hour = CAST(OLD.ts / 3600 AS INTEGER) AND samples <= 0;
END;
`);
function getSetting(k, def) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
  return row ? row.value : def;
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(k, String(v));
}

/* ---------------- users ---------------- */
const userQ = {
  byName: db.prepare('SELECT * FROM users WHERE username = ?'),
  byId: db.prepare('SELECT * FROM users WHERE id = ?'),
  all: db.prepare('SELECT id, username, role, created_at FROM users ORDER BY id'),
  ins: db.prepare('INSERT INTO users(username, pass_hash, role, created_at) VALUES(?,?,?,?)'),
  del: db.prepare('DELETE FROM users WHERE id = ?'),
  pass: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
  count: db.prepare('SELECT COUNT(*) AS c FROM users'),
};

/* ---------------- sessions ---------------- */
const sessQ = {
  ins: db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?,?,?,?)'),
  get: db.prepare('SELECT s.*, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'),
  del: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  delUser: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  prune: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
};

/* ---------------- nodes ---------------- */
const nodeQ = {
  all: db.prepare('SELECT * FROM nodes ORDER BY sort ASC, id ASC'),
  enabled: db.prepare('SELECT * FROM nodes WHERE enabled = 1 ORDER BY sort ASC, id ASC'),
  byId: db.prepare('SELECT * FROM nodes WHERE id = ?'),
  byToken: db.prepare('SELECT * FROM nodes WHERE token = ?'),
  ins: db.prepare(`INSERT INTO nodes(name, token, sort, created_at) VALUES(?,?,?,?)`),
  del: db.prepare('DELETE FROM nodes WHERE id = ?'),
  setName: db.prepare('UPDATE nodes SET name = ? WHERE id = ?'),
  setToken: db.prepare('UPDATE nodes SET token = ? WHERE id = ?'),
  setEnabled: db.prepare('UPDATE nodes SET enabled = ? WHERE id = ?'),
  setSort: db.prepare('UPDATE nodes SET sort = ? WHERE id = ?'),
  setCountry: db.prepare('UPDATE nodes SET country = ? WHERE id = ?'),
  touch: db.prepare(`UPDATE nodes SET last_seen = ?, agent_version = CASE WHEN ? <> '' THEN ? ELSE agent_version END WHERE id = ?`),
  requestUpdate: db.prepare('UPDATE nodes SET update_requested = 1, update_requested_at = ? WHERE id = ?'),
  clearUpdate: db.prepare('UPDATE nodes SET update_requested = 0 WHERE id = ?'),
  setTrafficState: db.prepare(`UPDATE nodes SET last_rx_total = ?, last_tx_total = ?,
      last_rx_wm = ?, last_tx_wm = ?, last_ingest_ts = ? WHERE id = ?`),
  /* 上报里缺字段（空串 / 0）时保留旧值，避免一次不带 meta 的上报把节点信息清空 */
  meta: db.prepare(`UPDATE nodes SET
      os=COALESCE(NULLIF(?, ''), os),
      kernel=COALESCE(NULLIF(?, ''), kernel),
      virt=COALESCE(NULLIF(?, ''), virt),
      cpu_model=COALESCE(NULLIF(?, ''), cpu_model),
      cpu_cores=COALESCE(NULLIF(?, 0), cpu_cores),
      mem_total_kb=COALESCE(NULLIF(?, 0), mem_total_kb),
      disk_total_kb=COALESCE(NULLIF(?, 0), disk_total_kb),
      ip4=COALESCE(NULLIF(?, ''), ip4),
      ip6=COALESCE(NULLIF(?, ''), ip6),
      timezone=COALESCE(NULLIF(?, ''), timezone),
      name=CASE WHEN name='' OR name='新节点' THEN ? ELSE name END WHERE id=?`),
};

/* ---------------- 流量防呆事件 ---------------- */
const trafficEventQ = {
  ins: db.prepare('INSERT INTO traffic_events(node_id, ts, kind, direction, bytes) VALUES(?,?,?,?,?)'),
  setKind: db.prepare('UPDATE traffic_events SET kind = ? WHERE id = ?'),
  since: db.prepare('SELECT ts, kind, direction, bytes FROM traffic_events WHERE node_id = ? AND ts >= ? ORDER BY ts DESC, id DESC LIMIT ?'),
  counts: db.prepare(`SELECT kind, direction, COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS bytes, MAX(ts) AS last_ts
    FROM traffic_events WHERE node_id = ? AND ts >= ? GROUP BY kind, direction`),
  prune: db.prepare('DELETE FROM traffic_events WHERE ts < ?'),
};

/* ---------------- 按小时样本覆盖（轻量索引表） ---------------- */
const metricHourQ = {
  touch: db.prepare('INSERT OR IGNORE INTO metrics_hours(node_id, hour) VALUES(?, ?)'),
  prune: db.prepare('DELETE FROM metrics_hours WHERE hour < ?'),
};

/* ---------------- metrics ---------------- */
const metricQ = {
  ins: db.prepare(`INSERT INTO metrics(node_id, ts, cpu, load1, load5, load15, mem_used_kb, swap_used_kb,
      disk_used_kb, net_rx_bps, net_tx_bps, rx_bytes, tx_bytes, uptime_s)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(node_id, ts) DO UPDATE SET cpu=excluded.cpu, load1=excluded.load1, load5=excluded.load5,
      load15=excluded.load15, mem_used_kb=excluded.mem_used_kb, swap_used_kb=excluded.swap_used_kb,
      disk_used_kb=excluded.disk_used_kb, net_rx_bps=excluded.net_rx_bps, net_tx_bps=excluded.net_tx_bps,
      rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes, uptime_s=excluded.uptime_s`),
  latest: db.prepare('SELECT * FROM metrics WHERE node_id = ? ORDER BY ts DESC LIMIT 1'),
  /* 24 小时在线状态条：只取上报时间戳，覆盖区间由服务端合并计算 */
  tsRange: db.prepare('SELECT ts FROM metrics WHERE node_id = ? AND ts >= ? AND ts <= ? ORDER BY ts'),
  /* 所有节点中最早的一条上报：用于区分「节点离线」和「面板自己没在观测」 */
  earliest: db.prepare('SELECT MIN(ts) AS ts FROM metrics WHERE ts >= ?'),
  range: db.prepare(`SELECT (ts - (ts % ?)) AS t, AVG(cpu) AS cpu, AVG(load1) AS load1, AVG(mem_used_kb) AS mem_used_kb,
      AVG(swap_used_kb) AS swap_used_kb, AVG(disk_used_kb) AS disk_used_kb,
      AVG(net_rx_bps) AS net_rx_bps, AVG(net_tx_bps) AS net_tx_bps,
      SUM(rx_bytes) AS rx_bytes, SUM(tx_bytes) AS tx_bytes
    FROM metrics WHERE node_id = ? AND ts >= ? GROUP BY t ORDER BY t`),
  prune: db.prepare('DELETE FROM metrics WHERE ts < ?'),
  latIns: db.prepare(`INSERT INTO latency(node_id, ts, net, lat_min, lat_avg, lat_max) VALUES(?,?,?,?,?,?)
    ON CONFLICT(node_id, ts, net) DO UPDATE SET lat_min=excluded.lat_min, lat_avg=excluded.lat_avg, lat_max=excluded.lat_max`),
  latRange: db.prepare(`SELECT (ts - (ts % ?)) AS t, net,
      AVG(lat_avg) AS avg, MIN(lat_min) AS min, MAX(lat_max) AS max
    FROM latency WHERE node_id = ? AND ts >= ? GROUP BY t, net ORDER BY t`),
  latNets: db.prepare('SELECT DISTINCT net FROM latency WHERE node_id = ? ORDER BY net'),
  latPrune: db.prepare('DELETE FROM latency WHERE ts < ?'),
  dailyUp: db.prepare(`INSERT INTO metrics_daily(node_id, day, sum_cpu, sum_mem, sum_disk, rx_bytes, tx_bytes, samples)
    VALUES(?,?,?,?,?,?,?,1)
    ON CONFLICT(node_id, day) DO UPDATE SET
      sum_cpu = sum_cpu + excluded.sum_cpu, sum_mem = sum_mem + excluded.sum_mem,
      sum_disk = sum_disk + excluded.sum_disk, rx_bytes = rx_bytes + excluded.rx_bytes,
      tx_bytes = tx_bytes + excluded.tx_bytes, samples = samples + 1`),
  dailyRange: db.prepare(`SELECT day AS t, SUM(sum_cpu)/SUM(samples) AS cpu, SUM(sum_mem)/SUM(samples) AS mem_used_kb,
      SUM(sum_disk)/SUM(samples) AS disk_used_kb, SUM(rx_bytes) AS rx_bytes, SUM(tx_bytes) AS tx_bytes
    FROM metrics_daily WHERE node_id = ? AND day >= ? GROUP BY day ORDER BY day`),
  monthlyTraffic: db.prepare(`SELECT COALESCE(SUM(rx_bytes),0) AS rx, COALESCE(SUM(tx_bytes),0) AS tx
    FROM metrics_daily WHERE node_id = ? AND day >= ?`),
};

/* ---------------- 自定义探针 ---------------- */
const probeQ = {
  all: db.prepare('SELECT * FROM probes ORDER BY sort ASC, id ASC'),
  enabled: db.prepare('SELECT * FROM probes WHERE enabled = 1 ORDER BY sort ASC, id ASC'),
  byId: db.prepare('SELECT * FROM probes WHERE id = ?'),
  byName: db.prepare('SELECT * FROM probes WHERE name = ? ORDER BY id LIMIT 1'),
  count: db.prepare('SELECT COUNT(*) AS c FROM probes'),
  maxSort: db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM probes'),
  ins: db.prepare('INSERT INTO probes(name, type, host, port, enabled, sort, created_at) VALUES(?,?,?,?,?,?,?)'),
  del: db.prepare('DELETE FROM probes WHERE id = ?'),
  setName: db.prepare('UPDATE probes SET name = ? WHERE id = ?'),
  setType: db.prepare('UPDATE probes SET type = ? WHERE id = ?'),
  setHost: db.prepare('UPDATE probes SET host = ? WHERE id = ?'),
  setPort: db.prepare('UPDATE probes SET port = ? WHERE id = ?'),
  setEnabled: db.prepare('UPDATE probes SET enabled = ? WHERE id = ?'),
  setSort: db.prepare('UPDATE probes SET sort = ? WHERE id = ?'),
};

const probeLatQ = {
  ins: db.prepare(`INSERT INTO probe_latency(node_id, probe_id, ts, lat_min, lat_avg, lat_max) VALUES(?,?,?,?,?,?)
    ON CONFLICT(node_id, probe_id, ts) DO UPDATE SET lat_min = excluded.lat_min,
      lat_avg = excluded.lat_avg, lat_max = excluded.lat_max`),
  range: db.prepare(`SELECT (ts - (ts % ?)) AS t, probe_id,
      MIN(lat_min) AS min, AVG(lat_avg) AS avg, MAX(lat_max) AS max
    FROM probe_latency WHERE node_id = ? AND ts >= ? GROUP BY t, probe_id ORDER BY t`),
  latest: db.prepare(`SELECT l.probe_id, l.lat_avg AS latency, l.ts FROM probe_latency l
    JOIN (SELECT probe_id, MAX(ts) AS mts FROM probe_latency WHERE node_id = ? GROUP BY probe_id) m
      ON m.probe_id = l.probe_id AND m.mts = l.ts
    WHERE l.node_id = ?`),
  /* 所选时间范围内的延迟分布：均值、P95/P99（最近秩）、抖动（相邻成功样本差的均值）、丢包按样本数统计 */
  stats: db.prepare(`WITH s AS (
      SELECT probe_id, ts, lat_avg,
             LAG(lat_avg) OVER (PARTITION BY probe_id ORDER BY ts) AS prev
        FROM probe_latency WHERE node_id = ? AND ts >= ?
    ), a AS (
      SELECT probe_id, COUNT(*) AS n,
             SUM(CASE WHEN lat_avg IS NULL THEN 1 ELSE 0 END) AS fail,
             AVG(lat_avg) AS avg,
             AVG(CASE WHEN lat_avg IS NOT NULL AND prev IS NOT NULL THEN ABS(lat_avg - prev) END) AS jitter
        FROM s GROUP BY probe_id
    ), r AS (
      SELECT probe_id, lat_avg,
             ROW_NUMBER() OVER (PARTITION BY probe_id ORDER BY lat_avg) AS rn
        FROM s WHERE lat_avg IS NOT NULL
    )
    SELECT a.probe_id, a.n, a.fail, a.avg, a.jitter,
           MAX(CASE WHEN r.rn = ((a.n - a.fail) * 95 + 99) / 100 THEN r.lat_avg END) AS p95,
           MAX(CASE WHEN r.rn = ((a.n - a.fail) * 99 + 99) / 100 THEN r.lat_avg END) AS p99
      FROM a LEFT JOIN r ON r.probe_id = a.probe_id
     GROUP BY a.probe_id`),
  prune: db.prepare('DELETE FROM probe_latency WHERE ts < ?'),
  delProbe: db.prepare('DELETE FROM probe_latency WHERE probe_id = ?'),
  /* 仪表盘卡片用：每个节点每个目标的平均延迟与丢包率 */
  summary: db.prepare(`SELECT node_id, probe_id,
      AVG(lat_avg) AS avg,
      SUM(CASE WHEN lat_avg IS NULL THEN 1 ELSE 0 END) AS fail,
      COUNT(*) AS n
    FROM probe_latency WHERE ts >= ? GROUP BY node_id, probe_id`),
};

/* 内置的四条线路本质上就是四个 ICMP 探针：首次启动时建好，之后和自建探针一样可以改名改 IP */
const DEFAULT_PROBES = [
  { name: '电信', host: '202.96.209.133' },
  { name: '联通', host: '210.22.97.1' },
  { name: '移动', host: '120.196.165.24' },
  { name: '国际', host: '1.1.1.1' },
];

function seedProbes() {
  const now = Math.floor(Date.now() / 1000);
  const order = new Map(DEFAULT_PROBES.map((p, i) => [p.name, (i + 1) * 10]));
  if (probeQ.count.get().c === 0) {
    DEFAULT_PROBES.forEach((p) => probeQ.ins.run(p.name, 'icmp', p.host, 0, 1, order.get(p.name), now));
  }
  /* 老库：latency 表里的线路数据搬到 probe_latency，曲线不断 */
  const known = new Map(DEFAULT_PROBES.map((p) => [p.name, p.host]));
  const nets = db.prepare('SELECT DISTINCT net FROM latency').all().map((r) => r.net);
  for (const net of nets) {
    let probe = probeQ.byName.get(net);
    if (!probe) {
      const host = known.get(net) || '';
      const r = probeQ.ins.run(net, 'icmp', host, 0, host ? 1 : 0, order.get(net) || 90, now);
      probe = { id: Number(r.lastInsertRowid) };
    }
    db.prepare(`INSERT INTO probe_latency(node_id, probe_id, ts, lat_min, lat_avg, lat_max)
      SELECT node_id, ?, ts, lat_min, lat_avg, lat_max FROM latency WHERE net = ?
      ON CONFLICT(node_id, probe_id, ts) DO NOTHING`).run(probe.id, net);
  }
}
seedProbes();

/* 每天第一次上报时写一次日聚合（同一 ts 段内多次合并） */function rollup(nodeId, ts, cpu, memKb, diskKb, rx, tx) {
  const day = Math.floor(ts / 86400) * 86400;
  metricQ.dailyUp.run(nodeId, day, cpu, memKb, diskKb, rx, tx);
}

function prune(retentionDays) {
  const cut = Math.floor(Date.now() / 1000) - retentionDays * 86400;
  metricQ.prune.run(cut);
  metricHourQ.prune.run(Math.floor(cut / 3600) - 1);
  metricQ.latPrune.run(cut);
  probeLatQ.prune.run(cut);
  trafficEventQ.prune.run(cut);
  sessQ.prune.run(Math.floor(Date.now() / 1000));
}

module.exports = {
  db, DATA_DIR,
  getSetting, setSetting,
  userQ, sessQ, nodeQ, metricQ, metricHourQ, probeQ, probeLatQ, trafficEventQ,
  rollup, prune,
};
