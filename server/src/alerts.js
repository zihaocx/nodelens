'use strict';
/* NodeLens · Telegram 告警
 * 对启用节点评估：离线、CPU、内存、磁盘、每核 1 分钟负载、数据可信度变红。
 * 状态持久化在 alert_state：持续计时、已发送/待重试；重启不重复轰炸。
 * 每个异常 episode 只发送一次（可选按 repeatSec 重复），恢复后发送一次恢复通知。
 * Telegram Bot Token 只保存在 settings 的 alertsConfig 中，绝不回传前端或写日志。 */
const { db, getSetting, setSetting, nodeQ, metricQ } = require('./db');
const { publicReport: trustPublicReport } = require('./trust');

const SETTINGS_KEY = 'alertsConfig';
const ONLINE_WINDOW = 180;
const RETRY_SEC = 60;
const MAX_LOG_ROWS = 200;
const TELEGRAM_API = () => String(process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');

const DEFAULTS = Object.freeze({
  enabled: false,
  botToken: '',
  chatId: '',
  offlineEnabled: true,
  offlineSec: 300,
  cpuEnabled: true,
  cpuPct: 90,
  memEnabled: true,
  memPct: 90,
  diskEnabled: true,
  diskPct: 90,
  loadEnabled: true,
  loadPerCore: 2,
  trustEnabled: true,
  sustainSec: 300,
  repeatSec: 0,
});
const BOOL_FIELDS = ['enabled', 'offlineEnabled', 'cpuEnabled', 'memEnabled', 'diskEnabled', 'loadEnabled', 'trustEnabled'];
const NUM_FIELDS = {
  offlineSec: { min: 30, max: 86400, label: '离线判定秒数', int: true },
  sustainSec: { min: 0, max: 86400, label: '持续秒数', int: true },
  repeatSec: { min: 0, max: 604800, label: '重复提醒间隔', int: true },
  cpuPct: { min: 1, max: 100, label: 'CPU 阈值' },
  memPct: { min: 1, max: 100, label: '内存阈值' },
  diskPct: { min: 1, max: 100, label: '磁盘阈值' },
  loadPerCore: { min: 0.1, max: 100, label: '每核负载阈值' },
};
const RULES = {
  offline: '节点离线',
  cpu: 'CPU 使用率过高',
  mem: '内存使用率过高',
  disk: '磁盘使用率过高',
  load: '每核负载过高',
  trust: '数据可信度异常',
};
const RULE_LABELS = { ...RULES, test: '测试通知' };
const TRUST_LABELS = { ok: '可信', warn: '基本可信', bad: '数据异常' };

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const stateQ = {
  get: db.prepare('SELECT * FROM alert_state WHERE node_id = ? AND rule = ?'),
  save: db.prepare(`INSERT INTO alert_state(node_id, rule, active, since, fired_at, tried_at, value)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(node_id, rule) DO UPDATE SET active = excluded.active, since = excluded.since,
      fired_at = excluded.fired_at, tried_at = excluded.tried_at, value = excluded.value`),
  del: db.prepare('DELETE FROM alert_state WHERE node_id = ? AND rule = ?'),
  clearAll: db.prepare('DELETE FROM alert_state'),
  clearNode: db.prepare('DELETE FROM alert_state WHERE node_id = ?'),
};
const logQ = {
  ins: db.prepare(`INSERT INTO alert_log(ts, node_id, node_name, rule, action, value, status, text, error)
    VALUES(?,?,?,?,?,?,?,?,?)`),
  recent: db.prepare(`SELECT id, ts, node_id, node_name, rule, action, value, status, text, error
    FROM alert_log ORDER BY id DESC LIMIT ?`),
  trim: db.prepare(`DELETE FROM alert_log WHERE id NOT IN
    (SELECT id FROM alert_log ORDER BY id DESC LIMIT ${MAX_LOG_ROWS})`),
};

function clampNum(key, raw) {
  const spec = NUM_FIELDS[key];
  let n = Number(raw);
  if (!Number.isFinite(n)) n = DEFAULTS[key];
  n = Math.max(spec.min, Math.min(spec.max, n));
  return spec.int ? Math.round(n) : Math.round(n * 100) / 100;
}

function getConfig() {
  let raw = {};
  try {
    const s = getSetting(SETTINGS_KEY, '');
    if (s) raw = JSON.parse(s) || {};
  } catch { raw = {}; }
  const cfg = { ...DEFAULTS };
  for (const k of BOOL_FIELDS) if (typeof raw[k] === 'boolean') cfg[k] = raw[k];
  if (typeof raw.botToken === 'string') cfg.botToken = raw.botToken;
  if (typeof raw.chatId === 'string') cfg.chatId = raw.chatId;
  for (const k of Object.keys(NUM_FIELDS)) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') cfg[k] = clampNum(k, raw[k]);
  }
  return cfg;
}

function publicConfig(cfg = getConfig()) {
  const { botToken, ...rest } = cfg;
  return { ...rest, botTokenSet: !!botToken, ready: !!(botToken && rest.chatId), active: !!(rest.enabled && botToken && rest.chatId) };
}

function updateConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, '请求格式不正确');
  const cur = getConfig();
  const next = { ...cur };
  for (const k of BOOL_FIELDS) if (body[k] !== undefined) next[k] = !!body[k];
  for (const [k, spec] of Object.entries(NUM_FIELDS)) {
    if (body[k] === undefined) continue;
    if (body[k] === null || body[k] === '' || !Number.isFinite(Number(body[k]))) throw httpError(400, `${spec.label}必须是数字`);
    const n = Number(body[k]);
    if (n < spec.min || n > spec.max) throw httpError(400, `${spec.label}应在 ${spec.min}–${spec.max} 之间`);
    next[k] = spec.int ? Math.round(n) : Math.round(n * 100) / 100;
  }
  if (body.chatId !== undefined) {
    if (typeof body.chatId !== 'string') throw httpError(400, 'Chat ID 格式不正确');
    const c = body.chatId.trim();
    if (c.length > 128 || /[\s\x00-\x1f]/.test(c) || (c && !/^(?:-?\d+|@[A-Za-z0-9_]{4,})$/.test(c))) {
      throw httpError(400, 'Chat ID 应为数字 ID（群组为负数）或 @频道用户名');
    }
    next.chatId = c;
  }
  if (body.clearBotToken === true) next.botToken = '';
  if (body.botToken !== undefined) {
    if (typeof body.botToken !== 'string') throw httpError(400, 'Bot Token 格式不正确');
    const t = body.botToken.trim();
    if (t) {
      if (t.length > 256 || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(t)) throw httpError(400, 'Bot Token 格式不正确（应类似 123456789:AA...）');
      next.botToken = t;
    }
  }
  if (next.enabled && (!next.botToken || !next.chatId)) throw httpError(400, '启用告警前请填写并保存 Telegram Bot Token 和 Chat ID');
  if (JSON.stringify(cur) !== JSON.stringify(next)) {
    setSetting(SETTINGS_KEY, JSON.stringify(next));
    /* 配置/阈值变化后重新开始持续计时与 episode，避免沿用旧阈值下的告警状态 */
    stateQ.clearAll.run();
  }
  return publicConfig(next);
}

function clearNodeState(nodeId) { stateQ.clearNode.run(Number(nodeId)); }

/* ---------- 时间/文案 ---------- */
function tzOffsetMin() {
  const v = Number(getSetting('tzOffset', process.env.TZ_OFFSET || 480));
  return Number.isFinite(v) ? v : 480;
}
function fmtTime(ts) {
  const d = new Date((Number(ts) + tzOffsetMin() * 60) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
function fmtDur(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60);
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h} 小时 ${rm} 分钟` : `${h} 小时`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d} 天 ${rh} 小时` : `${d} 天`;
}
function fmtPct(v) { return (Number(v) || 0).toFixed(1) + '%'; }
function clampText(s, max = 600) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function thresholdText(rule, value, cfg) {
  if (rule === 'cpu') return `${fmtPct(value)}（阈值 ${cfg.cpuPct}%）`;
  if (rule === 'mem') return `${fmtPct(value)}（阈值 ${cfg.memPct}%）`;
  if (rule === 'disk') return `${fmtPct(value)}（阈值 ${cfg.diskPct}%）`;
  if (rule === 'load') return `${Number(value).toFixed(2)}（阈值 ${cfg.loadPerCore}）`;
  return '';
}

function firingText(node, rule, value, cfg, now, extra = {}) {
  const lines = [`🔴 NodeLens 告警 · ${RULES[rule]}`, `节点：${node.name}`];
  if (rule === 'offline') {
    lines.push(`状态：已超过 ${fmtDur(cfg.offlineSec)} 未收到上报`);
    lines.push(`离线约：${fmtDur(value)}（最后上报 ${fmtTime(node.last_seen)}）`);
  } else if (rule === 'trust') {
    lines.push('状态：数据可信度等级变为「数据异常」');
    if (extra.detail) lines.push(`详情：${clampText(extra.detail)}`);
    if (extra.elapsedSec != null) lines.push(`持续：${fmtDur(extra.elapsedSec)}`);
  } else {
    lines.push(`当前：${thresholdText(rule, value, cfg)}`);
    if (extra.elapsedSec != null) lines.push(`持续：${fmtDur(extra.elapsedSec)}`);
  }
  lines.push(`时间：${fmtTime(now)}`);
  return lines.join('\n');
}

function recoveryText(node, rule, value, cfg, now, extra = {}) {
  const lines = [`🟢 NodeLens 恢复 · ${RULES[rule]}`, `节点：${node.name}`];
  if (rule === 'offline') {
    lines.push('节点已恢复上报。');
  } else if (rule === 'trust') {
    const label = TRUST_LABELS[extra.level] || extra.level || '已恢复';
    lines.push(`当前等级：${label}，已不再是数据异常。`);
  } else {
    lines.push(`当前：${thresholdText(rule, value, cfg)}，已回落到阈值以下。`);
  }
  lines.push(`时间：${fmtTime(now)}`);
  return lines.join('\n');
}

/* ---------- 日志/发送 ---------- */
function addLog(entry) {
  try {
    logQ.ins.run(entry.ts, entry.nodeId == null ? null : entry.nodeId, entry.nodeName || '', entry.rule, entry.action,
      entry.value == null ? null : entry.value, entry.status, clampText(entry.text, 4000), clampText(entry.error, 500));
    logQ.trim.run();
  } catch (e) { console.error('[alerts-log]', e.message); }
}

function getHistory(limit = 25) {
  const n = Math.max(1, Math.min(100, Number(limit) || 25));
  return logQ.recent.all(n).map((r) => ({
    id: r.id, ts: r.ts, nodeId: r.node_id, nodeName: r.node_name, rule: r.rule, ruleLabel: RULE_LABELS[r.rule] || r.rule,
    action: r.action, value: r.value, status: r.status, text: r.text, error: r.error,
  }));
}

async function sendTelegram(text, cfg = getConfig()) {
  if (!cfg.botToken || !cfg.chatId) throw httpError(400, '请先填写并保存 Telegram Bot Token 和 Chat ID');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let res;
  try {
    res = await fetch(`${TELEGRAM_API()}/bot${cfg.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw httpError(502, e && e.name === 'AbortError' ? 'Telegram 请求超时（10 秒）' : '无法连接 Telegram API');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 错误响应 */ }
  if (!res.ok || !data || data.ok !== true) {
    let detail = data && data.description ? String(data.description) : `HTTP ${res.status}`;
    if (cfg.botToken) detail = detail.split(cfg.botToken).join('***');
    throw httpError(502, `Telegram 发送失败：${clampText(detail, 200)}`);
  }
  return data.result || { ok: true };
}

async function sendTest(nowSec = Math.floor(Date.now() / 1000)) {
  const cfg = getConfig();
  if (!cfg.botToken || !cfg.chatId) throw httpError(400, '请先填写并保存 Telegram Bot Token 和 Chat ID');
  const text = `✅ NodeLens 测试通知\nTelegram 告警通道连接正常。\n时间：${fmtTime(nowSec)}`;
  try {
    const result = await sendTelegram(text, cfg);
    addLog({ ts: nowSec, nodeId: null, nodeName: '', rule: 'test', action: 'test', value: null, status: 'sent', text, error: '' });
    return { ok: true, text, messageId: result && result.message_id };
  } catch (e) {
    addLog({ ts: nowSec, nodeId: null, nodeName: '', rule: 'test', action: 'test', value: null, status: 'failed', text, error: e.message });
    throw e;
  }
}

/* ---------- 评估状态机 ---------- */
async function handleRule(node, rule, hit, value, cfg, now, nowMs, extra = {}) {
  if (hit === null || hit === undefined) return null; // 数据不新鲜/不可评估：保持原状态，既不误报恢复也不重复发
  let row = stateQ.get.get(node.id, rule);
  if (!hit) {
    if (!row) return null;
    if (!row.fired_at) { stateQ.del.run(node.id, rule); return null; }
    if (row.active) {
      stateQ.save.run(node.id, rule, 0, row.since || 0, row.fired_at, row.tried_at, value);
      row.active = 0;
    }
    if (row.tried_at && nowMs - row.tried_at < RETRY_SEC * 1000) return null;
    const text = recoveryText(node, rule, value, cfg, now, extra);
    try {
      await sendTelegram(text, cfg);
      addLog({ ts: now, nodeId: node.id, nodeName: node.name, rule, action: 'resolved', value, status: 'sent', text, error: '' });
      stateQ.del.run(node.id, rule);
      return 'sent';
    } catch (e) {
      addLog({ ts: now, nodeId: node.id, nodeName: node.name, rule, action: 'resolved', value, status: 'failed', text, error: e.message });
      stateQ.save.run(node.id, rule, 0, row.since || 0, row.fired_at, nowMs, value);
      return 'failed';
    }
  }

  if (!row || (!row.active && !row.fired_at)) {
    stateQ.save.run(node.id, rule, 1, nowMs, 0, 0, value);
    row = stateQ.get.get(node.id, rule);
  } else if (!row.active && row.fired_at) {
    /* 上一次恢复通知发送失败，随后条件又成立：沿用同一个 episode */
    stateQ.save.run(node.id, rule, 1, row.since || nowMs, row.fired_at, row.tried_at, value);
    row = stateQ.get.get(node.id, rule);
  }
  const sinceMs = row.since || nowMs;
  const sustained = extra.noSustain || cfg.sustainSec <= 0 || nowMs - sinceMs >= cfg.sustainSec * 1000;
  let due = false;
  if (!row.fired_at) due = sustained;
  else if (cfg.repeatSec > 0 && nowMs - row.fired_at >= cfg.repeatSec * 1000) due = true;
  if (!due) return null;
  if (row.tried_at && nowMs - row.tried_at < RETRY_SEC * 1000) return null;
  const text = firingText(node, rule, value, cfg, now, { ...extra, elapsedSec: extra.noSustain ? null : Math.max(0, (nowMs - sinceMs) / 1000) });
  try {
    await sendTelegram(text, cfg);
    addLog({ ts: now, nodeId: node.id, nodeName: node.name, rule, action: 'firing', value, status: 'sent', text, error: '' });
    stateQ.save.run(node.id, rule, 1, row.since || nowMs, nowMs, 0, value);
    return 'sent';
  } catch (e) {
    addLog({ ts: now, nodeId: node.id, nodeName: node.name, rule, action: 'firing', value, status: 'failed', text, error: e.message });
    stateQ.save.run(node.id, rule, 1, row.since || nowMs, row.fired_at || 0, nowMs, value);
    return 'failed';
  }
}

let ticking = false;
async function tick(now = Math.floor(Date.now() / 1000), nowMs = Date.now()) {
  if (ticking) return { skipped: true, sent: 0, failed: 0 };
  ticking = true;
  try {
    const cfg = getConfig();
    if (!cfg.enabled || !cfg.botToken || !cfg.chatId) return { enabled: false, sent: 0, failed: 0 };
    const nodes = nodeQ.enabled.all();
    let trustMap = null;
    if (cfg.trustEnabled) {
      try {
        const tr = trustPublicReport(now);
        trustMap = new Map((tr.nodes || []).map((n) => [n.id, n]));
      } catch (e) {
        /* 可信度诊断失败时只跳过该规则，不能把缺失报告当成恢复 */
        console.error('[alerts-trust]', e.message);
      }
    }
    let sent = 0, failed = 0;
    const count = (r) => { if (r === 'sent') sent++; else if (r === 'failed') failed++; };
    for (const n of nodes) {
      const m = metricQ.latest.get(n.id);
      const fresh = !!(n.last_seen > now - ONLINE_WINDOW && m && m.ts >= now - ONLINE_WINDOW);
      if (cfg.offlineEnabled) {
        const age = n.last_seen ? Math.max(0, now - n.last_seen) : 0;
        const hit = n.last_seen > 0 && age >= cfg.offlineSec;
        count(await handleRule(n, 'offline', hit, age, cfg, now, nowMs, { noSustain: true }));
      }
      if (!fresh) continue;
      if (cfg.cpuEnabled) {
        const v = Number(m.cpu) || 0;
        count(await handleRule(n, 'cpu', v > cfg.cpuPct, Math.round(v * 10) / 10, cfg, now, nowMs));
      }
      if (cfg.memEnabled && Number(n.mem_total_kb) > 0) {
        const v = Math.round((Number(m.mem_used_kb) / Number(n.mem_total_kb)) * 1000) / 10;
        if (Number.isFinite(v)) count(await handleRule(n, 'mem', v > cfg.memPct, v, cfg, now, nowMs));
      }
      if (cfg.diskEnabled && Number(n.disk_total_kb) > 0) {
        const v = Math.round((Number(m.disk_used_kb) / Number(n.disk_total_kb)) * 1000) / 10;
        if (Number.isFinite(v)) count(await handleRule(n, 'disk', v > cfg.diskPct, v, cfg, now, nowMs));
      }
      if (cfg.loadEnabled && Number(n.cpu_cores) > 0) {
        const v = Math.round(((Number(m.load1) || 0) / Number(n.cpu_cores)) * 100) / 100;
        count(await handleRule(n, 'load', v > cfg.loadPerCore, v, cfg, now, nowMs));
      }
      if (cfg.trustEnabled && trustMap) {
        const tn = trustMap.get(n.id);
        if (tn && tn.online) {
          const detail = (tn.issues && tn.issues[0] && tn.issues[0].text) || tn.summary || '';
          count(await handleRule(n, 'trust', tn.level === 'bad', null, cfg, now, nowMs, { detail, level: tn.level }));
        }
      }
    }
    return { enabled: true, sent, failed, at: now };
  } finally {
    ticking = false;
  }
}

function adminState(now = Math.floor(Date.now() / 1000)) {
  return { config: publicConfig(), history: getHistory(25), serverTime: now };
}

module.exports = {
  getConfig, publicConfig, updateConfig, clearNodeState, getHistory, sendTelegram, sendTest, tick, adminState,
  DEFAULTS, RULE_LABELS,
  _internals: { firingText, recoveryText, fmtTime, fmtDur, stateQ, logQ },
};
