'use strict';
/* NodeLens · 数据可信度诊断
 * 只读分析现有指标、流量防呆事件与 Agent 版本，回答「这些数字有多可信」。
 * 输出分两层：publicNode/publicReport 只含访客可见结论；adminReport 含排查明细。
 * 零第三方依赖，结果短时缓存（新上报/管理变更时主动失效）。 */
const fs = require('node:fs');
const path = require('node:path');
const { db, getSetting, trafficEventQ } = require('./db');
const { APP_VERSION } = require('./version');

const AGENT_DIR = path.join(__dirname, '..', '..', 'agent');
const DAY = 86400;
const HOUR = 3600;
const H24 = 24 * HOUR;
const D30 = 30 * DAY;
const CACHE_TTL_MS = 15000;
const EVENTS_VERSION = '1.2.0';

const AGENT_LATEST = (() => {
  try {
    const m = fs.readFileSync(path.join(AGENT_DIR, 'agent.sh'), 'utf8').match(/^AGENT_VERSION="([^"]+)"/m);
    return m ? m[1] : '0.0.0';
  } catch { return '0.0.0'; }
})();

function cmpVersion(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function allNodes() {
  return db.prepare('SELECT * FROM nodes ORDER BY sort ASC, id ASC').all();
}

const q = {
  recent: db.prepare(`SELECT ts, rx_bytes, tx_bytes, uptime_s FROM metrics
    WHERE node_id = ? AND ts >= ? AND ts <= ? ORDER BY ts`),
  /* 30 天历史只看小时索引：小时数和样本数都能直接汇总，不再扫描原始明细 */
  hours: db.prepare(`SELECT COUNT(*) AS hours, COALESCE(SUM(samples), 0) AS samples
    FROM metrics_hours WHERE node_id = ? AND hour >= ? AND hour <= ?`),
  /* 窗口边界所在小时可能只取了一部分，用主键范围查询扣掉小时内的窗外样本（各不足 1 小时） */
  beforeHour: db.prepare('SELECT COUNT(*) AS c FROM metrics WHERE node_id = ? AND ts >= ? AND ts < ?'),
  afterHour: db.prepare('SELECT COUNT(*) AS c FROM metrics WHERE node_id = ? AND ts > ? AND ts <= ?'),
  firstSample: db.prepare('SELECT ts FROM metrics WHERE node_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT 1'),
  lastSample: db.prepare('SELECT ts FROM metrics WHERE node_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1'),
  events: trafficEventQ.since,
  eventCounts: trafficEventQ.counts,
};

let cache = null;
function invalidateTrustCache() { cache = null; }

/* ---------- 小工具 ---------- */
function round1(n) { return Math.round(n * 10) / 10; }
function clampPct(n) { return Math.max(0, Math.min(100, round1(n))); }
function pctOf(part, whole) { return whole > 0 ? clampPct((part / whole) * 100) : 0; }
function nearestRank(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return Math.round(n) + ' B';
}
function fmtDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60);
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h} 小时 ${rm} 分钟` : `${h} 小时`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d} 天 ${rh} 小时` : `${d} 天`;
}
const LEVEL_ORDER = { ok: 0, warn: 1, bad: 2 };
function worse(a, b) { return (LEVEL_ORDER[b] || 0) > (LEVEL_ORDER[a] || 0) ? b : a; }

/* 在一串时间戳的「覆盖点」之间找空档：前一个点（或起点）到下一个点超过 limit 即缺口。
   尾部到 end 也按同样规则检查。返回 [from, to] 区间。 */
function findGaps(timestamps, start, end, limit) {
  const gaps = [];
  if (end <= start) return gaps;
  let cur = start;
  for (const ts of timestamps) {
    if (!Number.isFinite(ts) || ts < start) continue;
    if (ts > end) break;
    if (ts - cur > limit) gaps.push([cur, ts]);
    if (ts > cur) cur = ts;
  }
  if (end - cur > limit) gaps.push([cur, end]);
  return gaps;
}

/* 用全局无观测区间切分一个节点的缺口；落在全局缺口内的部分不计为节点自身问题 */
function splitGap(a, b, globalGaps) {
  const node = [];
  const glob = [];
  let cur = a;
  for (const [gs, ge] of globalGaps) {
    if (ge <= a || gs >= b) continue;
    if (gs > cur) node.push([cur, Math.min(gs, b)]);
    const os = Math.max(a, gs), oe = Math.min(b, ge);
    if (oe > os) glob.push([os, oe]);
    if (ge > cur) cur = ge;
    if (cur >= b) break;
  }
  if (cur < b) node.push([cur, b]);
  return { node, glob };
}

function overlapSec(intervals, from, to) {
  let sum = 0;
  for (const [s, e] of intervals) {
    const a = Math.max(from, s), b = Math.min(to, e);
    if (b > a) sum += b - a;
  }
  return sum;
}

function gapView([from, to]) {
  return { from, to, durationSec: Math.max(0, Math.round(to - from)) };
}

/* ---------- 单节点分析 ---------- */
function analyzeNode(n, ctx, recent) {
  const { nowSec, from24, gapLimit, settingSec, retentionDays, globalGaps } = ctx;
  const created = Number(n.created_at) || 0;
  const start = Math.min(nowSec, Math.max(from24, created));
  const rowTs = recent.map((r) => r.ts).filter((ts) => ts >= start);

  /* 24h 覆盖：只对「非全局缺口」的可观测时间计算节点自身覆盖率 */
  const rawGaps = findGaps(rowTs, start, nowSec, gapLimit);
  const nodeGaps = [];
  for (const [a, b] of rawGaps) {
    const { node } = splitGap(a, b, globalGaps);
    for (const g of node) if (g[1] > g[0]) nodeGaps.push(g);
  }
  const nodeMissingSec = nodeGaps.reduce((s, g) => s + (g[1] - g[0]), 0);
  const observedSpan = Math.max(0, nowSec - start) - overlapSec(globalGaps, start, nowSec);
  const globalOverlapSec = rawGaps.reduce((s, g) => s + overlapSec(globalGaps, g[0], g[1]), 0);
  let pct24 = null;
  if (observedSpan > 0) {
    pct24 = recent.length || nodeMissingSec > 0
      ? clampPct(((observedSpan - nodeMissingSec) / observedSpan) * 100)
      : 100;
    if (recent.length === 0) pct24 = 0;
  } else if (recent.length > 0) {
    pct24 = 100; // 新建节点与首次上报落在同一秒
  }
  const gaps24 = nodeGaps.map(gapView);
  const gapTotalSec = Math.round(nodeMissingSec);

  /* 30 天原始样本历史覆盖（保留策略以外的时段属于设计内不可见，不计缺失） */
  const histStart = Math.min(nowSec, Math.max(nowSec - D30, created || 0, nowSec - retentionDays * DAY));
  const startHour = Math.floor(histStart / 3600);
  const endHour = Math.floor(nowSec / 3600);
  const hourRows = q.hours.get(n.id, startHour, endHour);
  const presentHours = Number(hourRows.hours) || 0;
  let samples = Number(hourRows.samples) || 0;
  if (samples > 0) {
    const hourStartTs = startHour * HOUR;
    const hourEndTs = endHour * HOUR + HOUR - 1;
    if (histStart > hourStartTs) samples -= Number(q.beforeHour.get(n.id, hourStartTs, histStart).c) || 0;
    if (nowSec < hourEndTs) samples -= Number(q.afterHour.get(n.id, nowSec, hourEndTs).c) || 0;
    samples = Math.max(0, samples);
  }
  const firstRow = q.firstSample.get(n.id, histStart, nowSec);
  const lastRow = q.lastSample.get(n.id, histStart, nowSec);
  const presentDays = round1(presentHours / 24);
  const expectedHours = Math.max(0, (nowSec - histStart) / HOUR);
  const expectedDays = expectedHours / 24;
  let pct30;
  if (expectedHours <= 0) pct30 = samples > 0 ? 100 : 0;
  else pct30 = clampPct((presentHours / expectedHours) * 100);
  const coverage30 = {
    pct: pct30,
    presentDays,
    presentHours,
    expectedHours: round1(expectedHours),
    expectedDays: round1(expectedDays),
    samples,
    firstTs: firstRow ? Number(firstRow.ts) || 0 : 0,
    lastTs: lastRow ? Number(lastRow.ts) || 0 : 0,
    retentionDays,
    retentionLimited: retentionDays < 30,
  };

  /* 上报节奏：实际间隔分布（对照面板设置与缺口阈值） */
  const intervals = [];
  for (let i = 1; i < recent.length; i++) {
    const d = recent[i].ts - recent[i - 1].ts;
    if (d > 0) intervals.push(d);
  }
  const sortedInt = intervals.slice().sort((a, b) => a - b);
  const cadence = {
    samples: recent.length,
    intervals: intervals.length,
    p50Sec: nearestRank(sortedInt, 50),
    p95Sec: nearestRank(sortedInt, 95),
    maxSec: sortedInt.length ? sortedInt[sortedInt.length - 1] : null,
    longIntervals: intervals.filter((d) => d > gapLimit).length,
    settingSec: settingSec,
    gapLimitSec: gapLimit,
  };

  /* 24h 计数回退（uptime 倒退视为重启） */
  let reboots24h = 0, prevUp = null;
  for (const r of recent) {
    const up = Number(r.uptime_s) || 0;
    if (prevUp != null && prevUp > 0 && up > 0 && up < prevUp) reboots24h++;
    if (up > 0) prevUp = up;
  }

  /* 流量台账与防呆事件 */
  let rx24 = 0, tx24 = 0, maxSample = 0, largeSamples = 0;
  for (const r of recent) {
    const rx = Math.max(0, Number(r.rx_bytes) || 0);
    const tx = Math.max(0, Number(r.tx_bytes) || 0);
    rx24 += rx; tx24 += tx;
    maxSample = Math.max(maxSample, rx, tx);
    if (Math.max(rx, tx) >= 200 * 1024 * 1024) largeSamples++; // >=200 MB/样本 只作参考
  }
  const countEvents = (since) => {
    const out = { defer: 0, drift: 0, reset: 0, shared: 0 };
    for (const r of q.eventCounts.all(n.id, since)) {
      if (out[r.kind] !== undefined) out[r.kind] += Number(r.c) || 0;
    }
    return out;
  };
  const guard24 = countEvents(from24);
  const guard7d = countEvents(nowSec - 7 * DAY);
  const eventRows7d = q.events.all(n.id, nowSec - 7 * DAY, 30).map((r) => ({
    ts: r.ts, kind: r.kind, direction: r.direction, bytes: Number(r.bytes) || 0, bytesText: fmtBytes(r.bytes),
  }));
  const lastIngestTs = Number(n.last_ingest_ts) || 0;
  const lastRxTotal = Number(n.last_rx_total) || 0;
  const lastTxTotal = Number(n.last_tx_total) || 0;
  const lastRxWm = Number(n.last_rx_wm) || 0;
  const lastTxWm = Number(n.last_tx_wm) || 0;
  const pendingRx = lastIngestTs ? Math.max(0, lastRxTotal - lastRxWm) : 0;
  const pendingTx = lastIngestTs ? Math.max(0, lastTxTotal - lastTxWm) : 0;
  const pendingBytes = pendingRx + pendingTx;

  const sharedNote = `检测到 ${guard24.shared} 次疑似多台机器共用同一 token；异常增量已忽略，流量统计可能不完整`;
  const pendingNote = `有 ${fmtBytes(pendingBytes)} 突发流量正在分批补记，当前流量数字可能暂时偏低，下一轮上报会继续补记`;
  const resetNote = `流量累计计数大幅回落/重置 ${guard24.reset} 次（可能重启或网卡/计数器重置），回落瞬间的少量流量未计入；若随后回弹才会判为疑似共用 token`;
  const driftNote = `流量累计计数小幅回落 ${guard24.drift} 次（可能网卡重置或统计抖动），回落瞬间的少量流量未计入`;
  const trafficLevel = !recent.length ? 'unknown'
    : (guard24.shared > 0 ? 'bad'
      : (guard24.reset > 0 || guard24.drift > 0 || pendingBytes > 0 ? 'warn' : 'ok'));
  let trafficNote;
  if (!recent.length) trafficNote = '近 24 小时暂无流量样本';
  else if (guard24.shared > 0) trafficNote = sharedNote;
  else if (pendingBytes > 0) trafficNote = pendingNote;
  else if (guard24.reset > 0) trafficNote = resetNote;
  else if (guard24.drift > 0) trafficNote = driftNote;
  else if (guard24.defer > 0) trafficNote = '曾触发大流量分批补记，余量已全部追平，流量记录完整';
  else trafficNote = '流量增量核对正常，未触发异常保护';
  const trafficStatus = trafficLevel === 'bad' ? '发现异常'
    : trafficLevel === 'warn' ? (pendingBytes > 0 ? '补记中' : '有提示')
      : trafficLevel === 'ok' ? '正常' : '暂无样本';
  const traffic = {
    level: trafficLevel,
    status: trafficStatus,
    note: trafficNote,
    rx24hBytes: rx24,
    tx24hBytes: tx24,
    // 以下为管理员明细
    guard24,
    guard7d,
    pendingBytes: { rx: pendingRx, tx: pendingTx, total: pendingBytes },
    lastIngestTs,
    lastTotals: { rx: lastRxTotal, tx: lastTxTotal },
    watermarks: { rx: lastRxWm, tx: lastTxWm },
    maxSampleBytes: maxSample,
    largeSamples,
    events: eventRows7d,
  };

  /* 结论与问题列表（issues 全部公开安全） */
  const issues = [];
  const neverReported = !n.last_seen;
  if (!recent.length) {
    issues.push({
      level: 'warn', code: 'no_data',
      text: neverReported ? '尚未收到 Agent 上报数据' : '近 24 小时没有上报样本，无法评估当前数据',
    });
  } else {
    if (nodeGaps.length > 0) {
      const severe = pct24 != null && nodeMissingSec > observedSpan * 0.5;
      issues.push({
        level: severe ? 'bad' : 'warn', code: 'node_gap',
        text: `近 24 小时有 ${nodeGaps.length} 段节点自身缺口，共 ${fmtDuration(gapTotalSec)}（节点上报中断）`,
      });
    }
    if (guard24.shared > 0) {
      issues.push({ level: 'bad', code: 'traffic_shared', text: sharedNote });
    }
    if (pendingBytes > 0) {
      issues.push({ level: 'warn', code: 'traffic_pending', text: pendingNote });
    } else if (guard24.reset > 0) {
      issues.push({ level: 'warn', code: 'traffic_reset', text: resetNote });
    }
    if (guard24.drift > 0) {
      issues.push({ level: 'warn', code: 'traffic_drift', text: driftNote });
    }
    if (!traffic.retentionLimited && pct30 < 99.5) {
      issues.push({
        level: 'warn', code: 'history_coverage',
        text: `近 30 天原始样本覆盖 ${pct30}%（有数据约 ${round1(presentHours / 24)} 天 / 应有 ${round1(expectedDays)} 天）${coverage30.firstTs ? `，最早样本 ${new Date(coverage30.firstTs * 1000).toISOString().slice(0, 10)}` : ''}`,
      });
    }
  }
  let level = 'ok';
  for (const it of issues) level = worse(level, it.level);
  if (!recent.length) level = 'warn';
  // 只有全局缺口、节点自身无问题时，节点仍是可信的；全局问题记在 overall
  const nodeLabel = level === 'bad' ? '数据异常' : level === 'warn' ? '基本可信' : '可信';
  const nodeSummary = issues.length ? issues[0].text
    : (recent.length ? '上报连续、流量记录正常' : (neverReported ? '等待首次上报' : '暂无数据'));

  const agentVersion = n.agent_version || '';
  const agentLatest = AGENT_LATEST;
  const agentUnknown = !agentVersion;
  const agentOutdated = !!agentVersion && cmpVersion(agentVersion, agentLatest) < 0;
  const agent = {
    version: agentVersion || null,
    latest: agentLatest,
    unknown: agentUnknown,
    outdated: agentOutdated,
    updatePending: !!n.update_requested,
    updateRequestedAt: Number(n.update_requested_at) || 0,
    level: agentUnknown || agentOutdated ? 'warn' : 'ok',
    label: agentUnknown ? '旧版未上报版本' : (agentOutdated ? `v${agentVersion} → v${agentLatest}` : `v${agentVersion} 已是最新`),
  };

  return {
    id: n.id, name: n.name, enabled: !!n.enabled,
    online: n.last_seen > nowSec - 180,
    lastSeen: Number(n.last_seen) || 0,
    createdAt: created,
    level, label: nodeLabel, summary: nodeSummary, issues,
    coverage24h: {
      pct: pct24, observedSec: Math.round(observedSpan), missingSec: gapTotalSec,
      nodeGapCount: nodeGaps.length, globalOverlapSec: Math.round(globalOverlapSec),
      gaps: gaps24, gapsTruncated: false,
    },
    coverage30d: coverage30,
    traffic,
    cadence,
    reboots24h,
    agent,
  };
}

/* ---------- 汇总 ---------- */
function buildBase(nowSec = Math.floor(Date.now() / 1000)) {
  const settingSec = Math.max(10, Math.min(3600, Math.round(Number(getSetting('interval', '60')) || 60)));
  const gapLimit = Math.max(180, settingSec * 3);
  const retentionDays = Math.max(1, Math.min(3650, Math.round(Number(getSetting('retentionDays', '90')) || 90)));
  const from24 = nowSec - H24;
  /* 近 24h 每个节点本来就各查一次明细用于缺口/节奏/流量；全局时间戳直接由这些行合并，
     省掉一次对所有节点 24h 索引的 DISTINCT 扫描（全局缺口语义不变：任一节点有样本即算有观测）。 */
  const rawNodes = allNodes();
  const recentByNode = new Map();
  const globalTs = [];
  for (const n of rawNodes) {
    const rows = q.recent.all(n.id, from24, nowSec);
    recentByNode.set(n.id, rows);
    for (const r of rows) globalTs.push(r.ts);
  }
  globalTs.sort((a, b) => a - b);
  const globalGaps = findGaps(globalTs, from24, nowSec, gapLimit);
  const ctx = { nowSec, from24, gapLimit, settingSec, retentionDays, globalGaps };
  const nodes = rawNodes.map((n) => analyzeNode(n, ctx, recentByNode.get(n.id)));
  return {
    generatedAt: nowSec,
    window: {
      hours: 24, days: 30, from24, from30: nowSec - D30, now: nowSec,
      gapLimitSec: gapLimit, settingIntervalSec: settingSec, retentionDays,
    },
    globalGaps,
    globalGapSec: Math.round(globalGaps.reduce((s, g) => s + (g[1] - g[0]), 0)),
    nodes,
  };
}

function getBase(nowSec) {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.base;
  const base = buildBase(nowSec);
  cache = { at: Date.now(), base };
  return base;
}

function overallOf(base, nodes, admin) {
  const enabled = nodes.filter((n) => n.enabled);
  const counts = {
    total: enabled.length,
    online: enabled.filter((n) => n.online).length,
    ok: enabled.filter((n) => n.level === 'ok').length,
    warn: enabled.filter((n) => n.level === 'warn').length,
    bad: enabled.filter((n) => n.level === 'bad').length,
  };
  if (admin) counts.disabled = nodes.length - enabled.length;
  const issues = [];
  const globalGaps = base.globalGaps.map(gapView);
  if (globalGaps.length) {
    issues.push({
      level: 'warn', code: 'global_gap',
      text: `近 24 小时有 ${globalGaps.length} 段全局观测缺口，共 ${fmtDuration(base.globalGapSec)}（面板未采集或全部节点同时无上报）`,
    });
  }
  if (!nodes.length) {
    issues.push({ level: 'warn', code: 'no_nodes', text: '暂无节点可供诊断' });
  } else if (!enabled.length && !admin) {
    issues.push({ level: 'warn', code: 'no_enabled', text: '暂无启用中的节点' });
  }
  let level = 'ok';
  if (counts.bad > 0) level = 'bad';
  else if (counts.warn > 0 || globalGaps.length || !enabled.length) level = 'warn';
  const label = level === 'bad' ? '发现数据异常' : level === 'warn' ? '部分数据有缺口' : '数据可信';
  const parts = [];
  if (counts.bad) parts.push(`${counts.bad} 个节点数据异常`);
  if (counts.warn) parts.push(`${counts.warn} 个节点有缺口或提示`);
  if (globalGaps.length) parts.push(`全局观测缺口 ${globalGaps.length} 段（${fmtDuration(base.globalGapSec)}）`);
  if (!nodes.length) parts.push('暂无节点');
  const summary = parts.length ? parts.join(' · ') : '所有节点上报连续、流量记录正常，数据覆盖完整';
  const overall = {
    level, label, summary, counts, issues,
    globalGaps, globalGapCount: globalGaps.length, globalGapSec: base.globalGapSec,
  };
  if (admin) {
    const outdated = enabled.filter((n) => n.agent && n.agent.outdated).length;
    const unknown = enabled.filter((n) => n.agent && n.agent.unknown).length;
    const pending = enabled.filter((n) => n.agent && n.agent.updatePending).length;
    overall.advisories = {
      agentOutdated: outdated,
      agentUnknown: unknown,
      agentUpdatePending: pending,
      text: [
        unknown ? `${unknown} 个旧版 Agent 未上报版本` : '',
        outdated ? `${outdated} 个 Agent 版本落后` : '',
        pending ? `${pending} 个等待更新` : '',
      ].filter(Boolean).join(' · ') || 'Agent 版本均正常',
    };
  }
  return overall;
}

/* ---------- 输出整形 ---------- */
function publicTraffic(t) {
  return {
    level: t.level, status: t.status, note: t.note,
    rx24hBytes: t.rx24hBytes, tx24hBytes: t.tx24hBytes,
  };
}
function publicNode(n) {
  return {
    id: n.id, name: n.name, online: n.online, enabled: n.enabled,
    level: n.level, label: n.label, summary: n.summary, issues: n.issues,
    coverage24h: {
      pct: n.coverage24h.pct, observedSec: n.coverage24h.observedSec,
      missingSec: n.coverage24h.missingSec, nodeGapCount: n.coverage24h.nodeGapCount,
      gaps: n.coverage24h.gaps.slice(-8), gapsTruncated: n.coverage24h.gaps.length > 8,
    },
    coverage30d: { ...n.coverage30d },
    traffic: publicTraffic(n.traffic),
  };
}
function publicReport(nowSec) {
  const base = getBase(nowSec);
  const nodes = base.nodes.filter((n) => n.enabled);
  return {
    generatedAt: base.generatedAt,
    version: APP_VERSION,
    overall: overallOf(base, nodes, false),
    window: base.window,
    nodes: nodes.map(publicNode),
  };
}

function adminNode(n) {
  const t = n.traffic;
  return {
    ...publicNode(n),
    agent: { ...n.agent },
    cadence: { ...n.cadence },
    reboots24h: n.reboots24h,
    coverage24h: {
      ...publicNode(n).coverage24h,
      gaps: n.coverage24h.gaps.slice(-20),
      gapsTruncated: n.coverage24h.gaps.length > 20,
    },
    traffic: {
      ...publicTraffic(t),
      guard24h: { ...t.guard24 },
      guard7d: { ...t.guard7d },
      pendingBytes: { ...t.pendingBytes },
      lastIngestTs: t.lastIngestTs,
      lastTotals: { ...t.lastTotals },
      watermarks: { ...t.watermarks },
      maxSampleBytes: t.maxSampleBytes,
      largeSamples: t.largeSamples,
      events: t.events.slice(),
    },
  };
}
function adminReport(nowSec) {
  const base = getBase(nowSec);
  return {
    generatedAt: base.generatedAt,
    version: APP_VERSION,
    agentLatest: AGENT_LATEST,
    overall: overallOf(base, base.nodes, true),
    window: base.window,
    notes: [
      `流量防呆事件台账从 v${EVENTS_VERSION} 起记录；更早的历史只能按样本覆盖与数据连续性判断。`,
      `缺口判定：相邻两次上报间隔超过 ${base.window.gapLimitSec} 秒（面板设置间隔 ${base.window.settingIntervalSec} 秒的 3 倍，最少 180 秒）记为一个缺口。`,
      `「节点缺口」是会与其他节点正常上报时段重合的缺口；全局无上报时段单独列出，不归咎于单个节点。`,
      '近 30 天原始样本覆盖受节点创建时间与数据保留策略限制；超过保留期的历史流量仍保存在日聚合中。',
    ],
    nodes: base.nodes.map(adminNode),
  };
}

module.exports = {
  getBase, publicReport, adminReport, invalidateTrustCache,
  _internals: { findGaps, splitGap, nearestRank, fmtDuration, fmtBytes, AGENT_LATEST },
};
