'use strict';
/* NodeLens · HTTP 服务：静态站点 + 探针上报 API + 管理 API
 * 零第三方依赖，只使用 Node 内置模块。 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { db, DATA_DIR, getSetting, setSetting, userQ, nodeQ, metricQ, metricHourQ, probeQ, probeLatQ, trafficEventQ, rollup, prune } = require('./db');
const auth = require('./auth');
const { guessCountry, COUNTRY_NAMES } = require('./country');
const { APP_VERSION } = require('./version');
const { publicReport: trustPublicReport, adminReport: trustAdminReport, invalidateTrustCache } = require('./trust');
const alertSvc = require('./alerts');

const PORT = Number(process.env.PORT || 5000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const AGENT_DIR = path.join(__dirname, '..', '..', 'agent');

/* 时区偏移（分钟），让日聚合按本地自然日切分 */
const TZ_OFFSET = Number(getSetting('tzOffset', process.env.TZ_OFFSET || 480));

/* Agent 最新版本以仓库里的 agent.sh 为准，服务端与安装脚本无需各自维护一份版本号 */
const AGENT_LATEST = (() => {
  try {
    const m = fs.readFileSync(path.join(AGENT_DIR, 'agent.sh'), 'utf8').match(/^AGENT_VERSION="([^"]+)"/m);
    return m ? m[1] : '0.0.0';
  } catch { return '0.0.0'; }
})();

/* 更新检查：GitHub Release 只做只读查询，成功缓存 10 分钟、失败缓存 1 分钟避免频繁打 API */
const RELEASE_REPO = process.env.RELEASE_REPO || 'zihaocx/nodelens';
/* 仅测试时指向本地 mock；线上始终是 GitHub 官方 API */
const GITHUB_API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const CHANGELOG_FILE = path.join(__dirname, '..', '..', 'CHANGELOG.md');
let updateCheckCache = null;
async function fetchLatestRelease() {
  const nowMs = Date.now();
  if (updateCheckCache && nowMs - updateCheckCache.at < (updateCheckCache.data.error ? 60 * 1000 : 10 * 60 * 1000)) {
    return updateCheckCache.data;
  }
  const headers = { 'User-Agent': `NodeLens/${APP_VERSION}`, Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  let data;
  try {
    const r = await fetch(`${GITHUB_API}/repos/${RELEASE_REPO}/releases/latest`, { headers, signal: ctrl.signal });
    if (r.status === 404) {
      data = { latest: null, error: '尚未发布 Release' };
    } else {
      if (!r.ok) throw new Error(`GitHub API ${r.status}`);
      const j = await r.json();
      const latest = String(j.tag_name || '').replace(/^v/i, '');
      if (!latest) throw new Error('Release 缺少版本号');
      data = {
        latest,
        url: j.html_url || `https://github.com/${RELEASE_REPO}/releases/latest`,
        name: j.name || j.tag_name || '',
        publishedAt: j.published_at || '',
        notes: String(j.body || ''),
      };
    }
  } catch (e) {
    data = { latest: null, error: e.name === 'AbortError' ? '检查超时' : (e.message || '检查失败') };
  } finally {
    clearTimeout(timer);
  }
  updateCheckCache = { at: nowMs, data };
  return data;
}

/* ---------------- 小工具 ---------------- */
const now = () => Math.floor(Date.now() / 1000);
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const int = (v, def = 0) => Math.round(num(v, def));
/* 比较点分版本号：a<b 返回 -1，a>b 返回 1，相同返回 0 */
function cmpVersion(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function json(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.sh': 'text/x-shellscript; charset=utf-8',
};

/* 文本类静态资源走 gzip（echarts.min.js 1MB → ~330KB），gzip 结果按文件+大小+时间戳缓存 */
const GZIPPABLE = /^(text\/|application\/(javascript|json|xml|manifest)|image\/svg)/;
const gzCache = new Map();
function gzipped(file, buf) {
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { mtime = 0; }
  const key = `${file}|${buf.length}|${mtime}`;
  let hit = gzCache.get(key);
  if (!hit) {
    hit = zlib.gzipSync(buf, { level: 6 });
    if (gzCache.size > 80) gzCache.clear();
    gzCache.set(key, hit);
  }
  return hit;
}

function sendFile(res, file, { cache = false } = {}) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not Found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Cache-Control': cache ? 'public, max-age=86400' : 'no-store',
      'Vary': 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
    };
    const ae = String((res.req && res.req.headers['accept-encoding']) || '');
    let payload = buf;
    if (buf.length > 1024 && GZIPPABLE.test(type) && /\bgzip\b/.test(ae)) {
      try {
        payload = gzipped(file, buf);
        headers['Content-Encoding'] = 'gzip';
      } catch { payload = buf; }
    }
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers);
    res.end(payload);
  });
}

/* 简易登录限流：每 IP 每分钟 10 次失败 */
const loginHits = new Map();
function loginAllowed(ip) {
  const t = now();
  const rec = loginHits.get(ip);
  if (!rec || rec.reset < t) { loginHits.set(ip, { n: 1, reset: t + 60 }); return true; }
  rec.n++;
  return rec.n <= 10;
}

/* ---------------- 序列化 ---------------- */
const ONLINE_WINDOW = 180; // 秒

/* 默认按公开视图输出：ip4/ip6 仅对已登录用户返回。
 * 国家/地区仍由服务端用原始 IP 推断，但原始 IP 本身不会下发。
 * 管理接口必须显式传 true。 */
function nodeMeta(n, privateView = false) {
  const latest = metricQ.latest.get(n.id);
  const online = n.last_seen > now() - ONLINE_WINDOW;
  const m = latest || {};
  const agentVersion = n.agent_version || '';
  return {
    id: n.id,
    name: n.name,
    os: n.os, kernel: n.kernel, virt: n.virt,
    cpuModel: n.cpu_model, cores: n.cpu_cores,
    memTotalMb: Math.round((n.mem_total_kb || 0) / 1024),
    diskTotalGb: Math.round((n.disk_total_kb || 0) / 1024 / 1024),
    ip4: privateView ? (n.ip4 || '') : '', ip6: privateView ? (n.ip6 || '') : '',
    enabled: !!n.enabled, lastSeen: n.last_seen, online,
    country: n.country || guessCountry(n.name, n.ip4, n.timezone || ''),
    countryAuto: !n.country,
    cpu: num(m.cpu), load1: num(m.load1), load5: num(m.load5), load15: num(m.load15),
    memUsedMb: Math.round(num(m.mem_used_kb) / 1024),
    swapUsedMb: Math.round(num(m.swap_used_kb) / 1024),
    diskUsedGb: +(num(m.disk_used_kb) / 1024 / 1024).toFixed(2),
    netRxKbps: +(num(m.net_rx_bps) / 8192).toFixed(1),
    netTxKbps: +(num(m.net_tx_bps) / 8192).toFixed(1),
    uptimeS: int(m.uptime_s),
    cpuP: +num(m.cpu).toFixed(1),
    memP: n.mem_total_kb ? +((num(m.mem_used_kb) / n.mem_total_kb) * 100).toFixed(1) : 0,
    diskP: n.disk_total_kb ? +((num(m.disk_used_kb) / n.disk_total_kb) * 100).toFixed(1) : 0,
    agentVersion,
    agentLatest: AGENT_LATEST,
    agentOutdated: !!agentVersion && cmpVersion(agentVersion, AGENT_LATEST) < 0,
    updatePending: !!n.update_requested,
    updateRequestedAt: n.update_requested_at || 0,
  };
}

function nodeAllowed(n) { return !!n; }

/* 近 24 小时在线状态条：把每次上报视为覆盖 [ts, ts+ONLINE_WINDOW] 的在线区间，
   合并后按 30 分钟分桶（48 根），既能看到整段离线，也能显示一个桶里断了几分钟。
   结果按节点缓存 15 秒，避免 5 秒一次的仪表盘轮询反复扫 24 小时的指标行。 */
const UPTIME_WINDOW = 86400;
const UPTIME_BUCKET = 1800;
const UPTIME_BARS = 48;
const UPTIME_TTL_MS = 15000;
const uptimeCache = new Map();
function computeUptime(n, tnow = now()) {
  const hit = uptimeCache.get(n.id);
  if (hit && Date.now() - hit.at < UPTIME_TTL_MS) return hit.data;
  const from = tnow - UPTIME_WINDOW;
  const emptyBars = () => new Array(UPTIME_BARS).fill(null);
  if (!n.last_seen) {
    const data = { from, bucket: UPTIME_BUCKET, bars: emptyBars(), pct: null };
    uptimeCache.set(n.id, { at: Date.now(), data });
    return data;
  }
  const rows = metricQ.tsRange.all(n.id, from - ONLINE_WINDOW, tnow);
  const cov = new Array(UPTIME_BARS).fill(0);
  const created = n.created_at || from;
  /* 面板整体没有数据的时段（例如服务器停机/升级）不能算到每个节点头上。
     以所有节点里最早的一条上报作为全局观测起点；如果只是某个节点没上报，
     其他节点的数据仍在，它自己的缺失时段依然会如实显示为离线。 */
  const firstObserved = metricQ.earliest.get(from);
  const observedFrom = firstObserved && firstObserved.ts
    ? Math.min(tnow, Math.max(from, firstObserved.ts))
    : from;
  /* 统计起点：窗口内新建的节点从「首次上报」开始计时，不让后台创建到装好 Agent 的间隙
     被算成离线；早已存在的节点仍按整个 24h 窗口统计，长时间离线会如实显示红色。 */
  let firstTs = Infinity;
  for (const r of rows) if (r.ts < firstTs) firstTs = r.ts;
  if (!rows.length) firstTs = 0;
  let totalStart;
  if (!rows.length) totalStart = Math.min(tnow, Math.max(observedFrom, created));
  else if (created > from) totalStart = Math.min(tnow, Math.max(created, firstTs, observedFrom));
  else totalStart = observedFrom;
  /* 刚创建、首次上报与查询都落在同一秒时还没有经过时间：视为在线 100%，不要显示 — 或 0% */
  if (rows.length && totalStart >= tnow) {
    const bars = emptyBars();
    bars[UPTIME_BARS - 1] = 100;
    const data = { from, bucket: UPTIME_BUCKET, bars, pct: 100 };
    uptimeCache.set(n.id, { at: Date.now(), data });
    return data;
  }
  const tEnd = tnow;
  let onlineSec = 0;
  let curS = 0, curE = 0;
  const flush = () => {
    if (curE <= curS) return;
    for (let i = 0; i < UPTIME_BARS; i++) {
      const bs = from + i * UPTIME_BUCKET;
      const be = bs + UPTIME_BUCKET;
      const overlap = Math.min(curE, be) - Math.max(curS, bs);
      if (overlap > 0) cov[i] += overlap;
    }
    onlineSec += Math.max(0, Math.min(curE, tEnd) - Math.max(curS, totalStart));
  };
  for (const row of rows) {
    const ts = row.ts;
    if (!Number.isFinite(ts)) continue;
    const s = Math.max(ts, from);
    const e = Math.min(ts + ONLINE_WINDOW, tEnd);
    if (e <= from || e <= s) continue;
    if (curE > 0 && s <= curE) {
      if (e > curE) curE = e;
    } else {
      flush();
      curS = s; curE = e;
    }
  }
  flush();
  const bars = cov.map((c, i) => {
    const bs = from + i * UPTIME_BUCKET;
    const be = bs + UPTIME_BUCKET;
    if (be <= totalStart) return null; // 还没有开始观测的时间段
    const a = Math.max(bs, totalStart);
    const b = Math.min(be, tEnd);
    const span = b - a;
    if (span <= 0) return null;
    // 只按“已经可观测到的时间”算比例：新建节点或当前未走完的桶，全程在线就是 100%
    return Math.round(Math.max(0, Math.min(1, Math.min(c, span) / span)) * 100);
  });
  let pct = null;
  if (n.last_seen && tEnd > totalStart) {
    pct = Math.round(Math.max(0, Math.min(1, onlineSec / (tEnd - totalStart))) * 1000) / 10;
  }
  const data = { from, bucket: UPTIME_BUCKET, bars, pct };
  uptimeCache.set(n.id, { at: Date.now(), data });
  if (uptimeCache.size > 256) {
    for (const [k, v] of uptimeCache) if (Date.now() - v.at > 60000) uptimeCache.delete(k);
  }
  return data;
}

const RANGES = {
  '1h': { seconds: 3600, bucket: 60, daily: false },
  '1d': { seconds: 86400, bucket: 300, daily: false },
  '1M': { seconds: 30 * 86400, bucket: 86400, daily: true },
  '1Y': { seconds: 365 * 86400, bucket: 86400 * 1, daily: true },
};

/* ---------------- 路由 ---------------- */
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, pattern, handler, ...opts });

function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(pathname);
    if (m) return { r, params: m.slice(1) };
  }
  return null;
}

/* ========== 认证 ========== */
route('GET', /^\/api\/health$/, async (req, res) => {
  json(res, 200, { ok: true, ts: now(), version: APP_VERSION, agentVersion: AGENT_LATEST });
});

route('GET', /^\/api\/changelog$/, async (req, res) => {
  let content = '';
  try { content = fs.readFileSync(CHANGELOG_FILE, 'utf8'); } catch { /* 镜像里没有附带时返回空 */ }
  json(res, 200, { content });
});

route('POST', /^\/api\/login$/, async (req, res, _p, body, ctx) => {
  if (!loginAllowed(ctx.ip)) return json(res, 429, { error: '尝试过于频繁，请稍后再试' });
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const user = userQ.byName.get(username);
  if (!user || !auth.verifyPassword(password, user.pass_hash)) {
    return json(res, 401, { error: '用户名或密码错误' });
  }
  const { token, maxAge } = auth.createSession(user.id);
  auth.setSessionCookie(res, token, maxAge);
  json(res, 200, { ok: true, username: user.username, role: user.role });
});

route('POST', /^\/api\/logout$/, async (req, res, _p, _b, ctx) => {
  auth.destroySession(ctx.user && ctx.user.token);
  auth.clearSessionCookie(res);
  json(res, 200, { ok: true });
});

/* 当前登录状态：未登录也返回 200，前端据此显示「登录」还是「后台 / 退出」 */
route('GET', /^\/api\/me$/, async (req, res, _p, _b, ctx) => {
  if (!ctx.user) return json(res, 200, { authenticated: false, publicAccess: publicAccess() });
  json(res, 200, {
    authenticated: true, username: ctx.user.username, role: ctx.user.role, publicAccess: publicAccess(),
  });
});

/* ========== 探针上报 ==========
 * body: { meta:{name,os,kernel,virt,cpuModel,cores,memTotalMb,diskTotalGb,ip4,ip6},
 *         metrics:{cpu,load1,load5,load15,memUsedMb,swapUsedMb,diskUsedGb,netRxKbps,netTxKbps,rxBytes,txBytes,uptimeS},
 *         latency:[{net,min,avg,max}, ...],
 *         probes:[{id,latency|min,avg,max}, ...] }  各延迟目标的探测结果
 * 也兼容早期的扁平格式。 */
const lastBytes = new Map();
const deferredAt = new Map();
/* 单次上报最多记这么多（按间隔折算，至少按 1.5 Gbps 平均算），
   超出部分不丢，水位线只前进「上限」那么多，后面的上报继续把余量补记进去 */
const CAP_RATE = 1.5e9 / 8; /* 字节/秒 */
const CAP_FLOOR = 512 * 1024 * 1024;

/* 同一节点每分钟只打一条流量告警，避免刷屏 */
function warnOnce(node, kind, line) {
  const key = `${node.id}:${kind}`;
  const now = Date.now();
  if ((deferredAt.get(key) || 0) > now - 60000) return;
  deferredAt.set(key, now);
  console.log(`[ingest] ${node.name || node.id} ${line}`);
}
const gb = (bytes) => (bytes / 1024 ** 3).toFixed(2);

/* 从请求头取节点（Bearer token），供上报与延迟目标清单复用 */
function nodeFromReq(req) {
  const authz = String(req.headers.authorization || '');
  const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : String(req.headers['x-node-token'] || '');
  return token ? nodeQ.byToken.get(token) : null;
}

route('POST', /^\/api\/ingest$/, async (req, res, _p, body) => {
  const node = nodeFromReq(req);
  if (!node) return json(res, 401, { error: '无效的节点 token' });
  if (!node.enabled) return json(res, 403, { error: '节点已被禁用' });

  const ts = now();
  const m = body.metrics || body;
  const meta = body.meta || body;
  /* 新版 agent 会上报自身版本号；旧版不带该字段，保持为空表示「未知」 */
  const reportedVersion = String(body.agentVersion || '').trim();
  const agentVersion = /^\d{1,3}(\.\d{1,3}){0,3}$/.test(reportedVersion) ? reportedVersion : '';
  const mbToKb = (v) => Math.max(0, Math.round(num(v) * 1024));
  const gbToKb = (v) => Math.max(0, Math.round(num(v) * 1024 * 1024));
  const isNested = !!body.metrics;

  const cpu = Math.max(0, Math.min(100, num(m.cpu)));
  const memUsedKb = isNested ? mbToKb(m.memUsedMb) : Math.max(0, int(m.mem_used_kb));
  const swapKb = isNested ? mbToKb(m.swapUsedMb) : Math.max(0, int(m.swap_used_kb));
  const diskUsedKb = isNested ? gbToKb(m.diskUsedGb) : Math.max(0, int(m.disk_used_kb));

  /* 网速单位：agent v2 起上报 KB/s（字节）；老 agent 报的是 kbit/s，这里按版本换算成 bit/s 入库 */
  const isV2 = int(body.agent) >= 2;
  const kbps = (v) => {
    const n = Math.max(0, num(v));
    return Math.round(isV2 ? n * 8192 : n * 1024);
  };
  const netRxBps = kbps(m.netRxKbps);
  const netTxBps = kbps(m.netTxKbps);

  /* 流量：agent 上报累计字节，这里换算成增量后入库，便于区间/月度求和。
     同一 token 被两台机器（或两个 agent 进程）交替上报时，差分会把两台机器的
     累计值差当成一次流量（曾出现每次 12.69 GB、两天 18 TB 的假数据），
     因此保留水位线「只前进不后退」，并且单次增量有上限：
     超过上限的部分不丢弃，水位线只前进到「上次 + 上限」，下一次上报继续补记，
     这样突发流量最终会一分不差地记进来，只是可能晚几个上报周期。
     累计值变小视为计数器重置（重启），本次增量记 0 并以新值重新起算。 */
  const rxTotal = Math.max(0, int(m.rxBytes));
  const txTotal = Math.max(0, int(m.txBytes));
  /* 水位线优先取内存；服务刚重启时用 nodes 里落库的上一轮状态恢复，
     这样停机期间产生的流量与尚未补记的余量都不会因为重建容器而丢失。 */
  const prev = lastBytes.get(node.id) || (node.last_ingest_ts ? {
    rx: Number(node.last_rx_wm) || 0, tx: Number(node.last_tx_wm) || 0,
    lr: Number(node.last_rx_total) || 0, lt: Number(node.last_tx_total) || 0,
    ts: Number(node.last_ingest_ts) || 0,
  } : undefined);
  const span = prev ? Math.max(1, ts - prev.ts) : 0;
  const capOf = (bps) => Math.max(CAP_FLOOR, Math.round(CAP_RATE * span), Math.round((bps / 8) * span * 4));

  /* 累计值 → 增量：水位线 wm 只前进不后退；单次超过上限时分批补记（余量下次继续记）。
     last 是上一次上报的原始累计值。累计值回落时先保持旧水位线并记一条暂定 reset：
     - 下一轮仍在新低位继续增长 → 确认为单机计数器重置/网卡重置，从新的低位继续计数；
     - 下一轮回弹到旧水位线以上 → 说明有两个不同的累计计数器交替上报，暂定的 reset 升级为 shared（疑似共用 token）。 */
  const accumulate = (total, wm, last, bps, kind, pendingId) => {
    const cap = capOf(bps);
    if (last == null) return { delta: 0, wm: total, tag: '', log: '', amount: 0 };
    if (total >= last) {
      /* 上一轮大幅回落但尚未确认（或只是小幅 drift）：这次仍低于旧水位线 → 从新的低位恢复计数 */
      if (wm != null && total < wm) {
        const d = Math.max(0, total - last);
        if (d <= cap) return { delta: d, wm: total, tag: '', log: '', amount: d };
        return { delta: cap, wm: last + cap, tag: 'defer', log: `${kind} 单次增量 ${gb(d)} GB 超过上限，余量分批补记`, amount: d };
      }
      const d = Math.max(0, total - (wm ?? 0));
      const confirmSharedId = pendingId || null;
      const log = confirmSharedId ? `${kind} 累计值回弹超过原水位线，确认疑似同一 token 被多台机器共用` : '';
      if (d <= cap) return { delta: d, wm: total, tag: '', log, amount: d, confirmSharedId };
      return { delta: cap, wm: (wm ?? 0) + cap, tag: 'defer', log: `${kind} 单次增量 ${gb(d)} GB 超过上限，余量分批补记`, amount: d, confirmSharedId };
    }
    /* 只回落一小截（<=5%）：更像网卡/接口计数抖动或单个接口被重置，不足以判定另一台机器在共用 token；
       仍按旧水位线等待累计值追平，回落掉的少量字节视为未计入，并单独记为 drift 供诊断提示。 */
    if (total >= last * 0.95) {
      return { delta: 0, wm: wm ?? total, tag: 'drift', log: `${kind} 累计值小幅回落 ${gb(last - total)} GB（网卡重置或统计抖动），暂按原水位线等待追平`, amount: total };
    }
    /* 跌幅超过 5%：先保持旧水位线、记暂定 reset，等下一轮确认是单机计数重置还是两台机器交替 */
    return { delta: 0, wm: wm ?? total, tag: 'reset', log: `${kind} 累计值回落至原值的 ${Math.round((total / last) * 100)}%（可能计数器重置；若随后回弹则确认多机共用 token）`, amount: total };
  };

  const rx = accumulate(rxTotal, prev?.rx, prev?.lr, netRxBps, 'rx', prev?.pendingRxId || null);
  const tx = accumulate(txTotal, prev?.tx, prev?.lt, netTxBps, 'tx', prev?.pendingTxId || null);
  const rxDelta = rx.delta, txDelta = tx.delta;
  if (rx.log) warnOnce(node, 'rx-' + (rx.tag || 'shared'), rx.log);
  if (tx.log) warnOnce(node, 'tx-' + (tx.tag || 'shared'), tx.log);
  /* 写入防呆事件台账，供数据可信度诊断与管理员排查（保留策略随 prune 清理） */
  let pendingRxId = null, pendingTxId = null;
  for (const [dir, res] of [['rx', rx], ['tx', tx]]) {
    try {
      /* 回弹确认多机共用：把暂定的 reset 升级为 shared */
      if (res.confirmSharedId) trafficEventQ.setKind.run('shared', res.confirmSharedId);
      if (!res.tag) continue;
      const info = trafficEventQ.ins.run(node.id, ts, res.tag, dir, Math.max(0, Math.round(Number(res.amount) || 0)));
      if (res.tag === 'reset') {
        if (dir === 'rx') pendingRxId = Number(info.lastInsertRowid);
        else pendingTxId = Number(info.lastInsertRowid);
      }
    } catch (e) { console.error('[traffic-event]', e.message); }
  }

  if (rxTotal > 0 || txTotal > 0) {
    const state = {
      rx: rx.wm, tx: tx.wm, lr: rxTotal, lt: txTotal, ts,
      pendingRxId, pendingTxId,
    };
    lastBytes.set(node.id, state);
    try { nodeQ.setTrafficState.run(state.lr, state.lt, state.rx, state.tx, state.ts, node.id); }
    catch (e) { console.error('[traffic-state]', e.message); }
  }

  metricQ.ins.run(node.id, ts, cpu, num(m.load1), num(m.load5), num(m.load15),
    memUsedKb, swapKb, diskUsedKb,
    netRxBps, netTxBps, rxDelta, txDelta, int(m.uptimeS));
  try { metricHourQ.touch.run(node.id, Math.floor(ts / 3600)); }
  catch (e) { console.error('[metric-hour]', e.message); }

  /* 老 agent 报上来的 latency[{net,min,avg,max}]：按名字归到同名延迟目标上
     （内置的 电信/联通/移动/国际 现在也是普通目标），找不到同名目标就忽略 */
  const toLat = (v) => {
    const x = v == null || v === '' ? NaN : Number(v);
    return Number.isFinite(x) && x >= 0 && x < 600000 ? Math.round(x * 100) / 100 : null;
  };
  const latArr = Array.isArray(body.latency) ? body.latency : [];
  for (const item of latArr.slice(0, 50)) {
    if (!item) continue;
    const net = String(item.net || '').trim().slice(0, 48);
    if (!net) continue;
    const probe = probeQ.byName.get(net);
    if (!probe) continue;
    const av = toLat(item.avg);
    const mn = toLat(item.min);
    const mx = toLat(item.max);
    if (mn == null && av == null && mx == null) probeLatQ.ins.run(node.id, probe.id, ts, null, null, null);
    else probeLatQ.ins.run(node.id, probe.id, ts, mn == null ? av : mn, av == null ? mn : av, mx == null ? (av == null ? mn : av) : mx);
  }

  /* 延迟目标结果：latency 为 null / 负数表示超时或失败，也入库（图表上显示为断点）
     兼容两种上报：{id,latency} 单值，或 {id,min,avg,max} 三次探测的区间 */
  const probeArr = Array.isArray(body.probes) ? body.probes : [];
  for (const item of probeArr.slice(0, 100)) {
    if (!item) continue;
    const pid = int(item.id != null ? item.id : item.probeId);
    if (pid <= 0) continue;
    if (!probeQ.byId.get(pid)) continue;
    const clean = (v) => {
      const x = v == null || v === '' ? NaN : Number(v);
      return Number.isFinite(x) && x >= 0 && x < 600000 ? Math.round(x * 100) / 100 : null;
    };
    const single = clean(item.latency);
    let mn = clean(item.min);
    let av = clean(item.avg != null ? item.avg : item.latency);
    let mx = clean(item.max);
    if (single != null && av == null) av = single;
    if (mn == null && av == null && mx == null) {
      probeLatQ.ins.run(node.id, pid, ts, null, null, null); // 探测失败
    } else {
      if (mn == null) mn = av;
      if (mx == null) mx = av != null ? av : mn;
      if (av == null) av = mn != null ? mn : mx;
      probeLatQ.ins.run(node.id, pid, ts, mn, av, mx);
    }
  }

  rollup(node.id, ts, cpu, memUsedKb, diskUsedKb, rxDelta, txDelta);
  nodeQ.touch.run(ts, agentVersion, agentVersion, node.id);
  /* 节点已经跑到最新版就清掉后台的更新指令；还没跑到的会在响应里继续收到指令直到成功 */
  if (agentVersion && node.update_requested && cmpVersion(agentVersion, AGENT_LATEST) >= 0) {
    nodeQ.clearUpdate.run(node.id);
  }
  nodeQ.meta.run(
    String(meta.os || ''), String(meta.kernel || ''), String(meta.virt || ''),
    String(meta.cpuModel || ''), int(meta.cores), mbToKb(meta.memTotalMb), gbToKb(meta.diskTotalGb),
    String(meta.ip4 || ''), String(meta.ip6 || ''), String(meta.timezone || meta.tz || '').slice(0, 64),
    String(meta.name || meta.hostname || '').slice(0, 64), node.id,
  );
  /* 新上报会改变在线状态条，清掉该节点的缓存，让仪表盘下一次刷新就能看到 */
  uptimeCache.delete(node.id);
  invalidateTrustCache();

  const reply = { ok: true, id: node.id, ts, interval: Number(getSetting('interval', '60')) };
  if (agentVersion && node.update_requested && cmpVersion(agentVersion, AGENT_LATEST) < 0) {
    reply.update = AGENT_LATEST;
  }
  json(res, 200, reply);
});

/* 供 agent 拉取延迟目标清单（制表符分隔，便于 shell 解析）：id \t type \t host \t port \t name */
route('GET', /^\/api\/agent\/probes\.txt$/, async (req, res) => {
  const node = nodeFromReq(req);
  if (!node) { res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('unauthorized'); }
  if (!node.enabled) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('disabled'); }
  const lines = probeQ.enabled.all().map((p) => {
    const name = String(p.name || '').replace(/[\t\r\n]+/g, ' ').slice(0, 48);
    return [p.id, p.type, p.host, p.port || 0, name].join('\t');
  });
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(lines.length ? lines.join('\n') + '\n' : '');
});

/* ========== 面板数据 ========== */

/* 访客能不能直接看面板：默认开，可在后台「系统设置」里关掉 */
const publicAccess = () => getSetting('publicAccess', '1') !== '0';
/* 只读接口守卫：公开访问开着就放行访客，关掉了才要求登录 */
const readOnly = (ctx, res) => {
  if (ctx.user || publicAccess()) return true;
  json(res, 401, { error: '未登录' });
  return false;
};

route('GET', /^\/api\/nodes$/, async (req, res, _p, _b, ctx) => {
  if (!readOnly(ctx, res)) return;
  /* 在线状态条要用数据库原始列（last_seen / created_at）；列表其余字段仍是驼峰格式 */
  const rawNodes = nodeQ.enabled.all();
  const list = rawNodes.map((n) => nodeMeta(n, !!ctx.user));
  const rawById = new Map(rawNodes.map((n) => [n.id, n]));
  const monthStart = Math.floor(Date.now() / 1000) - 30 * 86400;
  let rx = 0, tx = 0;
  for (const n of list) {
    const t = metricQ.monthlyTraffic.get(n.id, monthStart);
    n.monthRxGb = +(t.rx / 1024 ** 3).toFixed(3);
    n.monthTxGb = +(t.tx / 1024 ** 3).toFixed(3);
    rx += t.rx; tx += t.tx;
  }

  /* 卡片上的延迟行：最近 30 分钟每目标平均延迟 + 丢包率（时钟偏差时退到 6 小时） */
  const probeList = probeQ.enabled.all();
  const probeById = new Map(probeList.map((p) => [p.id, p]));
  const since30 = Math.floor(Date.now() / 1000) - 30 * 60;
  let latRows = probeLatQ.summary.all(since30);
  if (!latRows.length) latRows = probeLatQ.summary.all(Math.floor(Date.now() / 1000) - 6 * 3600);
  const latByNode = new Map();
  for (const r of latRows) {
    const p = probeById.get(r.probe_id);
    if (!p) continue;
    if (!latByNode.has(r.node_id)) latByNode.set(r.node_id, []);
    latByNode.get(r.node_id).push({
      id: r.probe_id, name: p.name, type: p.type,
      avg: r.avg == null ? null : Math.round(r.avg * 10) / 10,
      loss: r.n ? +((r.fail / r.n) * 100).toFixed(1) : 0,
    });
  }
  const tnow = now();
  for (const n of list) {
    n.latency = latByNode.get(n.id) || [];
    n.uptime = computeUptime(rawById.get(n.id), tnow);
  }
  const online = list.filter((n) => n.online);
  json(res, 200, {
    nodes: list,
    summary: {
      total: list.length,
      online: online.length,
      avgPing: null,
      monthRxGb: +(rx / 1024 ** 3).toFixed(2),
      monthTxGb: +(tx / 1024 ** 3).toFixed(2),
    },
  });
});

/* 数据可信度（公开只读）：访客与登录用户看到相同的结论与依据，不含 Agent / 防呆运维明细 */
route('GET', /^\/api\/trust$/, async (req, res, _p, _b, ctx) => {
  if (!readOnly(ctx, res)) return;
  json(res, 200, trustPublicReport(now()));
});

route('GET', /^\/api\/node\/(\d+)$/, async (req, res, [_id], _b, ctx) => {
  if (!readOnly(ctx, res)) return;
  const n = nodeQ.byId.get(Number(_id));
  if (!n) return json(res, 404, { error: '节点不存在' });
  json(res, 200, { node: nodeMeta(n, !!ctx.user) });
});

/* 时序：?range=1h|1d|1M|1Y */
route('GET', /^\/api\/node\/(\d+)\/series$/, async (req, res, [id], _b, ctx, url) => {
  if (!readOnly(ctx, res)) return;
  const n = nodeQ.byId.get(Number(id));
  if (!n) return json(res, 404, { error: '节点不存在' });
  const rangeKey = String(url.searchParams.get('range') || '1d');
  const R = RANGES[rangeKey] || RANGES['1d'];
  const from = now() - R.seconds;
  const rows = R.daily
    ? metricQ.dailyRange.all(n.id, from)
    : metricQ.range.all(R.bucket, n.id, from);

  const memTotalKb = n.mem_total_kb || 1;
  const diskTotalKb = n.disk_total_kb || 1;
  const rxGb = rows.map((r) => +(num(r.rx_bytes) / 1024 ** 3).toFixed(3));
  const txGb = rows.map((r) => +(num(r.tx_bytes) / 1024 ** 3).toFixed(3));
  let accRx = 0, accTx = 0;
  const rxCumGb = rxGb.map((v) => +(accRx += v).toFixed(3));
  const txCumGb = txGb.map((v) => +(accTx += v).toFixed(3));
  const series = {
    labels: rows.map((r) => r.t),
    cpu: rows.map((r) => +num(r.cpu).toFixed(2)),
    load: rows.map((r) => +num(r.load1).toFixed(3)),
    mem: rows.map((r) => +(num(r.mem_used_kb) / 1024).toFixed(1)),
    swap: rows.map((r) => +(num(r.swap_used_kb) / 1024).toFixed(1)),
    memP: rows.map((r) => +((num(r.mem_used_kb) / memTotalKb) * 100).toFixed(1)),
    disk: rows.map((r) => +(num(r.disk_used_kb) / 1024 / 1024).toFixed(3)),
    diskP: rows.map((r) => +((num(r.disk_used_kb) / diskTotalKb) * 100).toFixed(1)),
    rxKbps: rows.map((r) => +(num(r.net_rx_bps) / 8192).toFixed(1)),
    txKbps: rows.map((r) => +(num(r.net_tx_bps) / 8192).toFixed(1)),
    rxGb, txGb, rxCumGb, txCumGb,
    totals: { rxGb: +(accRx).toFixed(2), txGb: +(accTx).toFixed(2) },
    range: rangeKey,
  };
  json(res, 200, series);
});

route('GET', /^\/api\/node\/(\d+)\/latency$/, async (req, res, [id], _b, ctx, url) => {
  if (!readOnly(ctx, res)) return;
  const n = nodeQ.byId.get(Number(id));
  if (!n) return json(res, 404, { error: '节点不存在' });
  const rangeKey = String(url.searchParams.get('range') || '1d');
  const R = RANGES[rangeKey] || RANGES['1d'];
  const from = now() - R.seconds;
  const rows = metricQ.latRange.all(R.bucket, n.id, from);

  const labels = [];
  const pos = new Map();
  const byNet = new Map();
  for (const r of rows) {
    if (!pos.has(r.t)) { pos.set(r.t, labels.length); labels.push(r.t); }
    if (!byNet.has(r.net)) byNet.set(r.net, new Map());
    byNet.get(r.net).set(r.t, r);
  }
  const preferred = ['电信', '联通', '移动', '国际'];
  const order = [...byNet.keys()].sort((a, b) => {
    const ia = preferred.indexOf(a), ib = preferred.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  const nets = {};
  for (const net of order) {
    const map = byNet.get(net);
    const col = (k) => labels.map((t) => { const r = map.get(t); return r && r[k] != null ? +Number(r[k]).toFixed(1) : null; });
    nets[net] = { avg: col('avg'), min: col('min'), max: col('max') };
  }
  json(res, 200, { labels, nets, order, range: rangeKey });
});

/* 某节点各延迟目标的时序：?range=1h|1d|1M|1Y */
route('GET', /^\/api\/node\/(\d+)\/probes$/, async (req, res, [id], _b, ctx, url) => {
  if (!readOnly(ctx, res)) return;
  const n = nodeQ.byId.get(Number(id));
  if (!n) return json(res, 404, { error: '节点不存在' });
  const rangeKey = String(url.searchParams.get('range') || '1d');
  const R = RANGES[rangeKey] || RANGES['1d'];
  const from = now() - R.seconds;

  const probes = probeQ.all.all(); // 停用的也列出来，历史数据仍可查看
  const latestRows = probeLatQ.latest.all(n.id, n.id);
  const latest = new Map(latestRows.map((r) => [r.probe_id, r]));

  const rows = probeLatQ.range.all(R.bucket, n.id, from);
  const statRows = probeLatQ.stats.all(n.id, from);
  const statById = new Map(statRows.map((r) => [r.probe_id, r]));
  const labels = [];
  const pos = new Map();
  const byProbe = new Map();
  for (const r of rows) {
    if (!pos.has(r.t)) { pos.set(r.t, labels.length); labels.push(r.t); }
    if (!byProbe.has(r.probe_id)) byProbe.set(r.probe_id, new Map());
    byProbe.get(r.probe_id).set(r.t, r);
  }

  const items = probes.map((p) => {
    const map = byProbe.get(p.id) || new Map();
    const col = (k) => labels.map((t) => {
      const r = map.get(t);
      return r && r[k] != null ? +Number(r[k]).toFixed(1) : null;
    });
    const lt = latest.get(p.id);
    const sr = statById.get(p.id);
    const stats = sr ? {
      samples: sr.n,
      success: sr.n - sr.fail,
      loss: sr.n ? +((sr.fail / sr.n) * 100).toFixed(1) : 0,
      avg: sr.avg == null ? null : +Number(sr.avg).toFixed(1),
      p95: sr.p95 == null ? null : +Number(sr.p95).toFixed(1),
      p99: sr.p99 == null ? null : +Number(sr.p99).toFixed(1),
      jitter: sr.jitter == null ? null : +Number(sr.jitter).toFixed(1),
    } : null;
    return {
      id: p.id, name: p.name, type: p.type, host: p.host, port: p.port,
      enabled: !!p.enabled,
      latest: lt ? (lt.latency == null ? null : +Number(lt.latency).toFixed(1)) : undefined,
      latestTs: lt ? lt.ts : 0,
      avg: col('avg'), min: col('min'), max: col('max'),
      stats,
    };
  });
  json(res, 200, { labels, items, range: rangeKey });
});

/* ========== 管理 API ========== */
const adminOnly = (ctx, res) => {
  if (!ctx.user) { json(res, 401, { error: '未登录' }); return false; }
  if (ctx.user.role !== 'admin') { json(res, 403, { error: '需要管理员权限' }); return false; }
  return true;
};

route('GET', /^\/api\/admin\/nodes$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const list = nodeQ.all.all().map((n) => ({ ...nodeMeta(n, true), token: n.token, sort: n.sort, createdAt: n.created_at }));
  json(res, 200, { nodes: list, agentLatest: AGENT_LATEST });
});

/* 数据可信度（管理员）：完整明细——上报节奏、流量台账、防呆事件、Agent 版本与待更新状态 */
route('GET', /^\/api\/admin\/trust$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, trustAdminReport(now()));
});

route('GET', /^\/api\/admin\/update-check$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const rel = await fetchLatestRelease();
  const latest = rel.latest || null;
  json(res, 200, {
    current: APP_VERSION,
    latest,
    hasUpdate: !!latest && cmpVersion(latest, APP_VERSION) > 0,
    releaseUrl: rel.url || `https://github.com/${RELEASE_REPO}/releases`,
    name: rel.name || '',
    publishedAt: rel.publishedAt || '',
    notes: rel.notes || '',
    error: rel.error || null,
    upgrade: 'docker compose pull && docker compose up -d',
  });
});

/* 国家/地区列表，给后台的下拉框用 */
route('GET', /^\/api\/admin\/countries$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, { countries: COUNTRY_NAMES });
});

route('POST', /^\/api\/admin\/nodes$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const name = String(body.name || '').trim().slice(0, 64) || '新节点';
  const token = auth.newNodeToken();
  const info = nodeQ.ins.run(name, token, 0, now());
  invalidateTrustCache();
  json(res, 200, { ok: true, id: Number(info.lastInsertRowid), token });
});

route('PATCH', /^\/api\/admin\/nodes\/order$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const ids = Array.isArray(body.ids) ? body.ids.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0) : [];
  if (!ids.length) return json(res, 400, { error: '缺少节点顺序' });
  ids.forEach((id, i) => nodeQ.setSort.run((i + 1) * 10, id));
  invalidateTrustCache();
  json(res, 200, { ok: true, count: ids.length });
});

route('PATCH', /^\/api\/admin\/nodes\/(\d+)$/, async (req, res, [id], body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const n = nodeQ.byId.get(Number(id));
  if (!n) return json(res, 404, { error: '节点不存在' });
  if (body.updateAgent) {
    if (!n.agent_version) {
      return json(res, 400, { error: '该节点的 Agent 版本未知（旧版），请在节点上重新执行安装命令升级到支持自动更新的版本' });
    }
    if (cmpVersion(n.agent_version, AGENT_LATEST) >= 0) {
      return json(res, 400, { error: `该节点 Agent 已是最新版本 v${AGENT_LATEST}` });
    }
    if (!n.update_requested) nodeQ.requestUpdate.run(now(), n.id);
    invalidateTrustCache();
    return json(res, 200, { ok: true, requested: true, pending: true, agentLatest: AGENT_LATEST });
  }
  if (typeof body.name === 'string' && body.name.trim()) nodeQ.setName.run(body.name.trim().slice(0, 64), n.id);
  if (typeof body.enabled === 'boolean') {
    const nextEnabled = body.enabled ? 1 : 0;
    nodeQ.setEnabled.run(nextEnabled, n.id);
    if (nextEnabled !== n.enabled) alertSvc.clearNodeState(n.id);
  }
  if (Number.isFinite(Number(body.sort))) nodeQ.setSort.run(Number(body.sort), n.id);
  if (typeof body.country === 'string') {
    const c = body.country.trim().toLowerCase();
    if (c && !/^[a-z]{2}$/.test(c)) return json(res, 400, { error: '国家代码应为两位字母，或留空自动识别' });
    nodeQ.setCountry.run(c, n.id);
  }
  if (body.resetToken) {
    const token = auth.newNodeToken();
    nodeQ.setToken.run(token, n.id);
    invalidateTrustCache();
    return json(res, 200, { ok: true, token });
  }
  invalidateTrustCache();
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/admin\/nodes\/(\d+)$/, async (req, res, [id], _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  nodeQ.del.run(Number(id));
  uptimeCache.delete(Number(id));
  invalidateTrustCache();
  json(res, 200, { ok: true });
});

/* ---------- 网络延迟目标管理 ---------- */
const PROBE_MAX = 50;
const probeView = (p) => ({
  id: p.id, name: p.name, type: p.type, host: p.host, port: p.port,
  enabled: !!p.enabled, sort: p.sort, createdAt: p.created_at,
});

function validateProbe(body, base = {}) {
  const out = {};
  if (body.name !== undefined) {
    const name = String(body.name || '').trim().slice(0, 48);
    if (!name) return { error: '请填写目标名称' };
    out.name = name;
  }
  if (body.type !== undefined) {
    const type = String(body.type || '').toLowerCase();
    if (type !== 'icmp' && type !== 'tcp') return { error: '类型只能是 icmp 或 tcp' };
    out.type = type;
  }
  if (body.host !== undefined) {
    const host = String(body.host || '').trim().toLowerCase();
    if (!host || host.length > 253) return { error: '请填写目标地址' };
    if (!/^[a-z0-9._:-]+$/.test(host)) return { error: '目标只能是域名或 IP 地址' };
    out.host = host;
  }
  if (body.port !== undefined) {
    const port = int(body.port);
    if (port < 0 || port > 65535) return { error: '端口需在 1-65535 之间' };
    out.port = port;
  }
  const type = out.type || base.type || 'icmp';
  const port = out.port !== undefined ? out.port : int(base.port);
  if (type === 'tcp' && (port < 1 || port > 65535)) return { error: 'TCP 目标需要填写 1-65535 的端口' };
  if (type === 'icmp') out.port = 0;
  return { value: out };
}

route('GET', /^\/api\/admin\/probes$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, { probes: probeQ.all.all().map(probeView), limit: PROBE_MAX });
});

route('POST', /^\/api\/admin\/probes$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const { c } = probeQ.count.get();
  if (c >= PROBE_MAX) return json(res, 400, { error: `最多只能创建 ${PROBE_MAX} 个延迟目标` });
  const v = validateProbe({ name: body.name, type: body.type ?? 'icmp', host: body.host, port: body.port ?? 0 });
  if (v.error) return json(res, 400, { error: v.error });
  const val = v.value;
  const sort = Number(probeQ.maxSort.get().m) + 10;
  const info = probeQ.ins.run(val.name, val.type, val.host, val.port || 0, 1, sort, now());
  json(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
});

route('PATCH', /^\/api\/admin\/probes\/(\d+)$/, async (req, res, [id], body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const p = probeQ.byId.get(Number(id));
  if (!p) return json(res, 404, { error: '目标不存在' });
  const v = validateProbe(body, p);
  if (v.error) return json(res, 400, { error: v.error });
  const val = v.value;
  if (val.name !== undefined) probeQ.setName.run(val.name, p.id);
  if (val.type !== undefined) probeQ.setType.run(val.type, p.id);
  if (val.host !== undefined) probeQ.setHost.run(val.host, p.id);
  if (val.port !== undefined) probeQ.setPort.run(val.port, p.id);
  if (typeof body.enabled === 'boolean') probeQ.setEnabled.run(body.enabled ? 1 : 0, p.id);
  if (Number.isFinite(Number(body.sort))) probeQ.setSort.run(Number(body.sort), p.id);
  json(res, 200, { ok: true, probe: probeView(probeQ.byId.get(p.id)) });
});

route('DELETE', /^\/api\/admin\/probes\/(\d+)$/, async (req, res, [id], _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  probeLatQ.delProbe.run(Number(id));
  probeQ.del.run(Number(id));
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/admin\/users$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, { users: userQ.all.all(), me: ctx.user.id });
});

route('POST', /^\/api\/admin\/users$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return json(res, 400, { error: '用户名需 3-32 位字母数字' });
  if (password.length < 6) return json(res, 400, { error: '密码至少 6 位' });
  if (userQ.byName.get(username)) return json(res, 409, { error: '用户名已存在' });
  userQ.ins.run(username, auth.hashPassword(password), 'admin', now());
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/admin\/users\/(\d+)$/, async (req, res, [id], _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  const target = userQ.byId.get(Number(id));
  if (!target) return json(res, 404, { error: '用户不存在' });
  const { c } = userQ.count.get();
  if (c <= 1) return json(res, 400, { error: '至少保留一个账号' });
  if (target.id === ctx.user.id) return json(res, 400, { error: '不能删除当前登录账号' });
  userQ.del.run(target.id);
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/admin\/password$/, async (req, res, _p, body, ctx) => {
  if (!ctx.user) return json(res, 401, { error: '未登录' });
  const user = userQ.byId.get(ctx.user.id);
  if (!user || !auth.verifyPassword(String(body.old || ''), user.pass_hash)) {
    return json(res, 400, { error: '原密码不正确' });
  }
  const next = String(body.new || '');
  if (next.length < 8) return json(res, 400, { error: '新密码至少 8 位' });
  userQ.pass.run(auth.hashPassword(next), user.id);
  json(res, 200, { ok: true });
});

/* 外观设置：壁纸与毛玻璃，访客也要能看到，所以单独开一个公开接口 */
const isWallUrl = (u) => !u || /^https?:\/\//i.test(u) || /^\/[^/]/.test(u);
const wallpaperUrl = () => {
  const u = String(getSetting('wallpaperUrl', '') || '').trim();
  return isWallUrl(u) && u.length <= 2000 ? u : '';
};
const glassOn = () => getSetting('glass', '0') === '1';
const glassOpacity = () => {
  const n = Number(getSetting('glassOpacity', '55'));
  return Number.isFinite(n) ? Math.min(100, Math.max(10, Math.round(n))) : 55;
};
const appearance = () => ({
  wallpaperUrl: wallpaperUrl(),
  glass: glassOn(),
  glassOpacity: glassOpacity(),
});

route('GET', /^\/api\/config$/, async (req, res) => {
  json(res, 200, { publicAccess: publicAccess(), ...appearance() });
});

route('GET', /^\/api\/admin\/settings$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, {
    retentionDays: Number(getSetting('retentionDays', '90')),
    interval: Number(getSetting('interval', '60')),
    publicAccess: publicAccess(),
    tzOffset: TZ_OFFSET,
    ...appearance(),
  });
});

route('PATCH', /^\/api\/admin\/settings$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  if (body.publicAccess !== undefined) {
    setSetting('publicAccess', body.publicAccess ? '1' : '0');
  }
  if (body.wallpaperUrl !== undefined) {
    const u = String(body.wallpaperUrl || '').trim();
    if (u && !isWallUrl(u)) return json(res, 400, { error: '壁纸链接必须是 http(s) 图片地址，或面板内的 / 开头路径' });
    if (u.length > 2000) return json(res, 400, { error: '壁纸链接太长' });
    setSetting('wallpaperUrl', u);
  }
  if (body.glass !== undefined) {
    setSetting('glass', body.glass ? '1' : '0');
  }
  if (body.glassOpacity !== undefined && Number.isFinite(Number(body.glassOpacity))) {
    setSetting('glassOpacity', Math.min(100, Math.max(10, Math.round(Number(body.glassOpacity)))));
  }
  if (Number.isFinite(Number(body.retentionDays))) {
    const d = Math.min(3650, Math.max(1, Math.round(Number(body.retentionDays))));
    setSetting('retentionDays', d);
  }
  if (Number.isFinite(Number(body.interval))) {
    setSetting('interval', Math.min(3600, Math.max(10, Math.round(Number(body.interval)))));
  }
  invalidateTrustCache();
  json(res, 200, { ok: true });
});

/* ========== Telegram 告警（管理员） ========== */
route('GET', /^\/api\/admin\/alerts$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  json(res, 200, alertSvc.adminState(now()));
});

route('PATCH', /^\/api\/admin\/alerts$/, async (req, res, _p, body, ctx) => {
  if (!adminOnly(ctx, res)) return;
  try {
    alertSvc.updateConfig(body);
    json(res, 200, { ok: true, ...alertSvc.adminState(now()) });
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    throw e;
  }
});

route('POST', /^\/api\/admin\/alerts\/test$/, async (req, res, _p, _b, ctx) => {
  if (!adminOnly(ctx, res)) return;
  try {
    const result = await alertSvc.sendTest(now());
    json(res, 200, { ok: true, messageId: result.messageId, message: '测试通知已发送，请检查 Telegram' });
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    throw e;
  }
});

/* ========== 静态与 SPA ========== */
function serveStatic(req, res, pathname) {
  if (pathname === '/install.sh') {
    return sendFile(res, path.join(AGENT_DIR, 'install.sh'));
  }
  if (pathname === '/agent.sh') {
    return sendFile(res, path.join(AGENT_DIR, 'agent.sh'));
  }
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (!err && st.isFile()) return sendFile(res, file);
    if (pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    /* 前端页面：未登录访问根路径先给登录页 */
    sendFile(res, path.join(PUBLIC_DIR, 'index.html'));
  });
}

/* ---------------- 启动 ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const ctx = { ip: req.socket.remoteAddress || '', user: auth.currentUser(req) };

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const hit = match(req.method, pathname);
  if (hit) {
    try {
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      await hit.r.handler(req, res, hit.params, body, ctx, url);
    } catch (err) {
      console.error('[api]', pathname, err.message);
      if (!res.headersSent) json(res, 400, { error: err.message || '请求处理失败' });
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  json(res, 404, { error: 'not found' });
});

/* 首次启动：初始化管理员账号（未指定 ADMIN_PASS 时随机生成强密码）
 * 已有账号时什么都不做——密码存在 data/nodelens.db 里，重建镜像/重启容器都不会变。 */
const initUser = auth.ensureAdmin(
  process.env.ADMIN_USER || 'admin',
  process.env.ADMIN_PASS || crypto.randomBytes(9).toString('base64url'),
);
if (initUser) {
  console.log(`\n  ▶ 已创建初始账号: ${initUser.username} / ${initUser.password}`);
  console.log('  ▶ 请登录后在「后台 → 账号」里修改密码');
  console.log(`  ▶ 密码已写入 ${path.join(DATA_DIR, 'initial-admin.txt')}，数据库在 ${path.join(DATA_DIR, 'nodelens.db')}\n`);
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'initial-admin.txt'),
      `username=${initUser.username}\npassword=${initUser.password}\n`, { mode: 0o600 });
  } catch { /* ignore */ }
} else {
  console.log(`  ▶ 数据目录 ${DATA_DIR} 已有 ${userQ.count.get().c} 个账号，跳过初始化（账号密码保持不变）`);
}

/* 容器里却没挂卷时提醒一下：否则每次重建镜像账号密码都会被重置 */
try {
  const inDocker = fs.existsSync('/.dockerenv');
  const sameDev = fs.statSync(DATA_DIR).dev === fs.statSync(path.dirname(DATA_DIR)).dev;
  if (inDocker && sameDev) {
    console.warn('\n  ⚠ 数据目录 ' + DATA_DIR + ' 不是挂载卷：重建容器会丢数据（账号、密码、历史）。'
      + '\n    请用 docker compose 启动，或在 docker run 时加上 -v $PWD/data:/data\n');
  }
} catch { /* ignore */ }

setInterval(() => {
  try { prune(Number(getSetting('retentionDays', '90'))); } catch (e) { console.error('[prune]', e.message); }
}, 10 * 60 * 1000).unref();

/* Telegram 告警调度：间隔可仅由测试环境变量缩短，生产默认 15 秒；未启用时 tick 立即返回 */
const ALERT_TICK_MS = Math.max(50, Number(process.env.ALERT_TICK_MS) || 15000);
setInterval(() => {
  alertSvc.tick().catch((e) => console.error('[alerts]', e.message));
}, ALERT_TICK_MS).unref();

server.listen(PORT, HOST, () => {
  console.log(`NodeLens listening on http://${HOST}:${PORT}  (data: ${DATA_DIR})`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
