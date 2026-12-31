'use strict';
/* NodeLens 集成测试：启动真实服务子进程 + 临时数据目录，零第三方依赖（Node >= 22.5） */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const PASSWORD = 'node-lens-test-pass';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('NodeLens v1.2 integration', () => {
  let proc, base, tmpDir, cookie, dbPath;
  let mock, mockSeen = null;
  let nodeId, nodeToken, probeId;
  let logs = '';

  async function api(pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    const res = await fetch(base + pathname, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, text, headers: res.headers };
  }

  const payload = (version) => ({
    agent: 2,
    ...(version !== undefined ? { agentVersion: version } : {}),
    meta: {
      name: '测试节点', os: 'Linux', kernel: '6.8.0', virt: 'kvm', cpuModel: 'Test CPU',
      cores: 2, memTotalMb: 2048, diskTotalGb: 40, ip4: '192.0.2.10', timezone: 'Asia/Shanghai',
    },
    metrics: {
      cpu: 12.5, load1: 0.5, load5: 0.4, load15: 0.3, memUsedMb: 512, swapUsedMb: 0,
      diskUsedGb: 10, netRxKbps: 10, netTxKbps: 20, rxBytes: 0, txBytes: 0, uptimeS: 300,
    },
    probes: [],
  });

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodelens-test-'));
    dbPath = path.join(tmpDir, 'nodelens.db');

    /* 本地 mock GitHub Release API，验证“检查更新”请求与解析（不访问外网） */
    mock = http.createServer((req, res) => {
      mockSeen = { url: req.url, auth: req.headers.authorization || '', ua: req.headers['user-agent'] || '' };
      if (req.url !== '/repos/zihaocx/nodelens/releases/latest') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end('{}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.4.0',
        html_url: 'https://github.com/zihaocx/nodelens/releases/tag/v1.4.0',
        name: 'NodeLens v1.4.0',
        published_at: '2026-12-31T00:00:00Z',
        body: 'Mock release notes',
      }));
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const mockPort = mock.address().port;

    const port = 20000 + Math.floor(Math.random() * 20000);
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATA_DIR: tmpDir,
        ADMIN_USER: 'admin',
        ADMIN_PASS: PASSWORD,
        GITHUB_API_URL: `http://127.0.0.1:${mockPort}`,
        GITHUB_TOKEN: 'test-token',
        NODE_NO_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { logs += d; });
    proc.stderr.on('data', (d) => { logs += d; });
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try {
        const r = await fetch(`${base}/api/health`);
        up = r.ok;
      } catch { /* 还没起来 */ }
      if (!up) await sleep(100);
    }
    if (!up) throw new Error('server did not start:\n' + logs);
  });

  after(async () => {
    if (proc && proc.exitCode === null) {
      proc.kill();
      await Promise.race([once(proc, 'exit'), sleep(3000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    if (mock) await new Promise((resolve) => mock.close(resolve));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('健康检查、更新日志接口与页面', async () => {
    const health = await api('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.version, '1.3.0');
    assert.equal(health.data.agentVersion, '1.0.0');

    const cl = await api('/api/changelog');
    assert.equal(cl.status, 200);
    assert.match(cl.data.content, /## v1\.1\.0/);
    assert.match(cl.data.content, /P95/);

    const page = await api('/changelog.html');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(page.text, /NodeLens 更新日志/);

    const index = await api('/');
    assert.match(index.text, /id="app-version"/);
  });

  it('管理接口需要登录，登录后可见版本号', async () => {
    assert.equal((await api('/api/admin/nodes')).status, 401);
    assert.equal((await api('/api/admin/update-check')).status, 401);
    const bad = await api('/api/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } });
    assert.equal(bad.status, 401);

    const login = await api('/api/login', { method: 'POST', body: { username: 'admin', password: PASSWORD } });
    assert.equal(login.status, 200);
    const raw = login.headers.getSetCookie()[0];
    assert.match(raw, /^nodelens_sid=/);
    assert.match(raw, /HttpOnly/);
    cookie = raw.split(';')[0];

    const me = await api('/api/me', { cookie });
    assert.equal(me.data.authenticated, true);
    const list = await api('/api/admin/nodes', { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.data.agentLatest, '1.0.0');
  });

  it('检查更新：解析最新 Release、比较版本并给出升级命令', async () => {
    const r = await api('/api/admin/update-check', { cookie });
    assert.equal(r.status, 200);
    assert.equal(r.data.current, '1.3.0');
    assert.equal(r.data.latest, '1.4.0');
    assert.equal(r.data.hasUpdate, true);
    assert.equal(r.data.releaseUrl, 'https://github.com/zihaocx/nodelens/releases/tag/v1.4.0');
    assert.equal(r.data.notes, 'Mock release notes');
    assert.equal(r.data.upgrade, 'docker compose pull && docker compose up -d');
    assert.match(mockSeen.url, /^\/repos\/zihaocx\/nodelens\/releases\/latest$/);
    assert.equal(mockSeen.auth, 'Bearer test-token');
    assert.match(mockSeen.ua, /^NodeLens\/1\.3\.0$/);
  });

  it('Agent 版本上报、一键更新指令的下发与确认', async () => {
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '生命周期测试' } });
    assert.equal(created.status, 200);
    nodeId = created.data.id;
    nodeToken = created.data.token;
    assert.match(nodeToken, /^nl_/);

    /* 旧版 Agent：不带版本号 */
    const old = await api('/api/ingest', { method: 'POST', token: nodeToken, body: payload(undefined) });
    assert.equal(old.status, 200);
    assert.equal(old.data.ok, true);
    assert.equal(old.data.update, undefined);
    let admin = await api('/api/admin/nodes', { cookie });
    let n = admin.data.nodes.find((x) => x.id === nodeId);
    assert.equal(n.agentVersion, '');
    assert.equal(n.agentOutdated, false);
    assert.equal(n.updatePending, false);
    let r = await api(`/api/admin/nodes/${nodeId}`, { method: 'PATCH', cookie, body: { updateAgent: true } });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /旧版/);

    /* 支持自动更新的旧版 Agent：上报 0.9.0 */
    await api('/api/ingest', { method: 'POST', token: nodeToken, body: payload('0.9.0') });
    admin = await api('/api/admin/nodes', { cookie });
    n = admin.data.nodes.find((x) => x.id === nodeId);
    assert.equal(n.agentVersion, '0.9.0');
    assert.equal(n.agentOutdated, true);
    assert.equal(n.updatePending, false);

    r = await api(`/api/admin/nodes/${nodeId}`, { method: 'PATCH', cookie, body: { updateAgent: true } });
    assert.equal(r.status, 200);
    assert.equal(r.data.pending, true);
    assert.equal(r.data.agentLatest, '1.0.0');
    admin = await api('/api/admin/nodes', { cookie });
    n = admin.data.nodes.find((x) => x.id === nodeId);
    assert.equal(n.updatePending, true);
    assert.ok(n.updateRequestedAt > 0);

    /* 再次点击不会重置请求时间，指令保持待处理 */
    const firstAt = n.updateRequestedAt;
    await api(`/api/admin/nodes/${nodeId}`, { method: 'PATCH', cookie, body: { updateAgent: true } });
    admin = await api('/api/admin/nodes', { cookie });
    assert.equal(admin.data.nodes.find((x) => x.id === nodeId).updateRequestedAt, firstAt);

    /* 未更新前，每次上报都会继续收到 update 指令 */
    const pending = await api('/api/ingest', { method: 'POST', token: nodeToken, body: payload('0.9.0') });
    assert.equal(pending.data.update, '1.0.0');

    /* 非法版本号不会覆盖数据库里的版本，也不会误清更新请求 */
    const badVer = await api('/api/ingest', { method: 'POST', token: nodeToken, body: payload('1.0.0; rm -rf /') });
    assert.equal(badVer.status, 200);
    assert.equal(badVer.data.update, undefined);
    admin = await api('/api/admin/nodes', { cookie });
    n = admin.data.nodes.find((x) => x.id === nodeId);
    assert.equal(n.agentVersion, '0.9.0');
    assert.equal(n.updatePending, true);

    /* Agent 跑到最新版：上报不再带指令，后台自动清除待更新状态 */
    const done = await api('/api/ingest', { method: 'POST', token: nodeToken, body: payload('1.0.0') });
    assert.equal(done.status, 200);
    assert.equal(done.data.update, undefined);
    admin = await api('/api/admin/nodes', { cookie });
    n = admin.data.nodes.find((x) => x.id === nodeId);
    assert.equal(n.agentVersion, '1.0.0');
    assert.equal(n.agentOutdated, false);
    assert.equal(n.updatePending, false);
    r = await api(`/api/admin/nodes/${nodeId}`, { method: 'PATCH', cookie, body: { updateAgent: true } });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /已是最新版本/);
  });

  it('近 24 小时在线状态条：48 个桶、新节点首报即显示 100%', async () => {
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '在线率测试' } });
    const id = created.data.id;
    const token = created.data.token;

    /* 还没上报时：48 个灰色桶，无在线率 */
    let list = await api('/api/nodes');
    let n = list.data.nodes.find((x) => x.id === id);
    assert.equal(n.uptime.bars.length, 48);
    assert.ok(n.uptime.bars.every((v) => v === null));
    assert.equal(n.uptime.pct, null);
    assert.equal(n.online, false);

    /* 首次上报后应立刻清缓存：不等 15 秒 TTL，当次请求即可看到在线状态条 */
    const ing = await api('/api/ingest', { method: 'POST', token, body: payload('1.0.0') });
    assert.equal(ing.status, 200);
    list = await api('/api/nodes');
    n = list.data.nodes.find((x) => x.id === id);
    assert.equal(n.online, true);
    assert.equal(n.uptime.bars.length, 48);
    assert.equal(n.uptime.pct, 100);
    assert.deepEqual(n.uptime.bars.slice(0, 47), new Array(47).fill(null));
    assert.equal(n.uptime.bars[47], 100);
    assert.equal(n.uptime.bucket, 1800);

    /* 新节点首次上报之前的旧时间段不应算作离线 */
    assert.ok(n.uptime.from <= Math.floor(Date.now() / 1000));
  });

  it('延迟质量统计：平均、P95、P99、抖动、丢包率（含超时样本与时间范围过滤）', async () => {
    const createdProbe = await api('/api/admin/probes', {
      method: 'POST', cookie, body: { name: '统计测试目标', type: 'tcp', host: 'example.com', port: 443 },
    });
    assert.equal(createdProbe.status, 200);
    probeId = createdProbe.data.id;

    /* 直接向同一 SQLite 写入 100 个样本：95 个成功（1..95 ms）+ 5 个超时，另加一个范围外的旧样本 */
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const ins = db.prepare('INSERT INTO probe_latency(node_id, probe_id, ts, lat_min, lat_avg, lat_max) VALUES(?,?,?,?,?,?)');
    const nowSec = Math.floor(Date.now() / 1000);
    const start = nowSec - 2000;
    for (let i = 0; i < 100; i++) {
      const v = i < 95 ? i + 1 : null;
      ins.run(nodeId, probeId, start + i * 2, v, v, v);
    }
    ins.run(nodeId, probeId, nowSec - 7200, 999, 999, 999); // 2 小时前，1h 范围不应计入
    db.close();

    assert.equal((await api('/api/health')).status, 200);
    const res = await api(`/api/node/${nodeId}/probes?range=1h`, { cookie });
    assert.equal(res.status, 200);
    const item = res.data.items.find((x) => x.id === probeId);
    assert.ok(item);
    assert.equal(item.stats.samples, 100);
    assert.equal(item.stats.success, 95);
    assert.equal(item.stats.loss, 5.0);
    assert.equal(item.stats.avg, 48.0);
    assert.equal(item.stats.p95, 91.0);
    assert.equal(item.stats.p99, 95.0);
    assert.equal(item.stats.jitter, 1.0);

    /* 1d 范围包含那个旧的 999ms 样本，统计随之变化，证明范围过滤生效 */
    const day = await api(`/api/node/${nodeId}/probes?range=1d`, { cookie });
    const dayItem = day.data.items.find((x) => x.id === probeId);
    assert.equal(dayItem.stats.samples, 101);
    assert.equal(dayItem.stats.p99, 999);
    assert.ok(dayItem.stats.avg > 48);

    /* 没有数据的默认目标统计为 null，前端不显示假数据 */
    const empty = res.data.items.find((x) => x.id !== probeId);
    assert.ok(empty);
    assert.equal(empty.stats, null);

    const dash = await api('/api/nodes');
    const card = dash.data.nodes.find((x) => x.id === nodeId);
    const lat = card.latency.find((x) => x.id === probeId);
    assert.ok(lat);
    /* 仪表盘卡片：近 30 分钟无样本时回退到近 6 小时，101 个样本里 5 个失败 → 5.0%；均值只算 96 个成功样本 = 57.9ms */
    assert.equal(lat.loss, 5.0);
    assert.equal(lat.avg, 57.9);
  });

  it('数据可信度：公开版只给结论，管理员版含节奏、流量台账与 Agent 明细', async () => {
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-基础' } });
    const id = created.data.id;
    const body = payload('1.0.0');
    body.metrics.rxBytes = 1000;
    body.metrics.txBytes = 500;
    assert.equal((await api('/api/ingest', { method: 'POST', token: created.data.token, body })).status, 200);

    const pub = await api('/api/trust');
    assert.equal(pub.status, 200);
    assert.equal(pub.data.version, '1.3.0');
    assert.equal(pub.data.window.hours, 24);
    assert.equal(pub.data.window.gapLimitSec, 180);
    const pn = pub.data.nodes.find((x) => x.id === id);
    assert.ok(pn);
    assert.equal(pn.level, 'ok');
    assert.equal(pn.label, '可信');
    assert.deepEqual(pn.issues, []);
    assert.equal(pn.coverage24h.pct, 100);
    assert.equal(pn.coverage24h.gaps.length, 0);
    assert.equal(pn.coverage30d.pct, 100);
    assert.equal(pn.traffic.level, 'ok');
    assert.equal(pn.traffic.status, '正常');
    // 公开版不暴露运维明细
    assert.equal(pn.agent, undefined);
    assert.equal(pn.cadence, undefined);
    assert.equal(pn.reboots24h, undefined);
    assert.equal(pn.traffic.guard24h, undefined);
    assert.equal(pn.traffic.pendingBytes, undefined);
    assert.equal(pn.traffic.events, undefined);
    assert.equal(pn.traffic.lastTotals, undefined);
    assert.ok(pub.data.overall.issues.every((i) => !i.code.startsWith('agent')));

    assert.equal((await api('/api/admin/trust')).status, 401);
    const adm = await api('/api/admin/trust', { cookie });
    assert.equal(adm.status, 200);
    assert.equal(adm.data.version, '1.3.0');
    assert.equal(adm.data.agentLatest, '1.0.0');
    assert.ok(Array.isArray(adm.data.notes) && adm.data.notes.length >= 3);
    assert.ok(adm.data.overall.advisories);
    const an = adm.data.nodes.find((x) => x.id === id);
    assert.ok(an);
    assert.equal(an.agent.version, '1.0.0');
    assert.equal(an.agent.level, 'ok');
    assert.equal(an.agent.outdated, false);
    assert.equal(an.cadence.samples, 1);
    assert.equal(an.cadence.p50Sec, null);
    assert.equal(an.cadence.gapLimitSec, 180);
    assert.equal(an.reboots24h, 0);
    assert.deepEqual(an.traffic.guard24h, { defer: 0, drift: 0, reset: 0, shared: 0 });
    assert.equal(an.traffic.pendingBytes.total, 0);
    assert.deepEqual(an.traffic.lastTotals, { rx: 1000, tx: 500 });
    assert.deepEqual(an.traffic.watermarks, { rx: 1000, tx: 500 });
    assert.ok(an.traffic.lastIngestTs > 0);
    assert.deepEqual(an.traffic.events, []);
  });

  it('数据可信度：节点自身缺口与全局观测缺口分开统计，后者不计入节点覆盖率', async () => {
    const gapNode = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-缺口节点' } });
    const obs = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-观测基线' } });
    const id = gapNode.data.id, obsId = obs.data.id;
    const now = Math.floor(Date.now() / 1000);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const ins = db.prepare('INSERT OR IGNORE INTO metrics(node_id, ts) VALUES(?,?)');
    const backdate = db.prepare('UPDATE nodes SET created_at = ? WHERE id = ?');
    backdate.run(now - 25 * 3600, id);
    backdate.run(now - 25 * 3600, obsId);
    const gapS = now - 7200, gapE = now - 6600;
    db.exec('BEGIN');
    for (let t = now - 86400; t <= now; t += 60) {
      ins.run(obsId, t);
      if (!(t > gapS && t < gapE)) ins.run(id, t);
    }
    db.exec(`INSERT OR IGNORE INTO metrics_hours(node_id, hour)
      SELECT DISTINCT node_id, CAST(ts / 3600 AS INTEGER) FROM metrics WHERE node_id IN (${id}, ${obsId})`);
    db.exec('COMMIT');
    db.close();

    /* 直接写入后各上报一次：更新 last_seen 并让可信度缓存失效 */
    assert.equal((await api('/api/ingest', { method: 'POST', token: gapNode.data.token, body: payload('1.0.0') })).status, 200);
    assert.equal((await api('/api/ingest', { method: 'POST', token: obs.data.token, body: payload('1.0.0') })).status, 200);

    let pub = await api('/api/trust');
    let n = pub.data.nodes.find((x) => x.id === id);
    assert.equal(pub.data.overall.globalGapCount, 0);
    assert.equal(n.coverage24h.nodeGapCount, 1);
    assert.equal(n.coverage24h.missingSec, 600);
    assert.equal(n.coverage24h.observedSec, 86400);
    assert.equal(n.coverage24h.pct, 99.3);
    assert.deepEqual(n.coverage24h.gaps, [{ from: gapS, to: gapE, durationSec: 600 }]);
    assert.equal(n.level, 'warn');
    assert.equal(n.label, '基本可信');
    assert.ok(n.issues.some((i) => i.code === 'node_gap' && i.level === 'warn'));
    assert.equal(pub.data.nodes.find((x) => x.id === obsId).coverage24h.pct, 100);

    /* 制造一段 1 小时内所有节点都无样本的全局缺口：节点自身缺口不变、总覆盖率不变 */
    const gS = now - 21600, gE = now - 18000;
    const db2 = new DatabaseSync(dbPath);
    db2.exec('PRAGMA busy_timeout = 5000');
    db2.prepare('DELETE FROM metrics WHERE node_id IN (?, ?) AND ts > ? AND ts < ?').run(id, obsId, gS, gE);
    db2.close();
    assert.equal((await api('/api/ingest', { method: 'POST', token: gapNode.data.token, body: payload('1.0.0') })).status, 200);

    pub = await api('/api/trust');
    n = pub.data.nodes.find((x) => x.id === id);
    assert.equal(pub.data.overall.globalGapCount, 1);
    assert.equal(pub.data.overall.globalGapSec, 3600);
    assert.deepEqual(pub.data.overall.globalGaps, [{ from: gS, to: gE, durationSec: 3600 }]);
    assert.ok(pub.data.overall.issues.some((i) => i.code === 'global_gap'));
    assert.equal(n.coverage24h.nodeGapCount, 1);
    assert.equal(n.coverage24h.missingSec, 600);
    assert.deepEqual(n.coverage24h.gaps, [{ from: gapS, to: gapE, durationSec: 600 }]);
    assert.equal(n.coverage24h.observedSec, 82800); // 24h 减去 1h 全局无观测
    assert.equal(n.coverage24h.pct, 99.3);
    assert.ok(!n.issues.some((i) => i.code === 'global_gap'), '全局问题归 overall，不标在节点上');
  });

  it('数据可信度：流量分批补记余量落库且可追平，共用 token / 计数器归零记入台账', async () => {
    /* 大流量分批补记：首次上报 1KB 建立基线，随后突然到 3GiB，单轮上限 512MiB */
    const flow = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-分批补记' } });
    const flowId = flow.data.id;
    const base = payload('1.0.0');
    base.metrics.rxBytes = 1000;
    base.metrics.txBytes = 1000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: flow.data.token, body: base })).status, 200);

    const THREE_GB = 3 * 1024 ** 3;
    const burst = payload('1.0.0');
    burst.metrics.rxBytes = THREE_GB;
    burst.metrics.txBytes = 1000;
    burst.metrics.netRxKbps = 100000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: flow.data.token, body: burst })).status, 200);

    let pub = await api('/api/trust');
    let pn = pub.data.nodes.find((x) => x.id === flowId);
    assert.equal(pn.level, 'warn');
    assert.equal(pn.traffic.level, 'warn');
    assert.equal(pn.traffic.status, '补记中');
    assert.match(pn.traffic.note, /分批补记/);
    assert.equal(pn.traffic.pendingBytes, undefined); // 公开版不显示具体台账
    assert.ok(pn.issues.some((i) => i.code === 'traffic_pending' && i.level === 'warn'));

    const adm = await api('/api/admin/trust', { cookie });
    const an = adm.data.nodes.find((x) => x.id === flowId);
    const CAP = 512 * 1024 * 1024;
    assert.equal(an.agent.version, '1.0.0');
    assert.equal(an.traffic.guard24h.defer, 1);
    assert.equal(an.traffic.guard7d.defer, 1);
    assert.equal(an.traffic.pendingBytes.rx, THREE_GB - (1000 + CAP));
    assert.equal(an.traffic.pendingBytes.tx, 0);
    assert.equal(an.traffic.lastTotals.rx, THREE_GB);
    assert.equal(an.traffic.watermarks.rx, 1000 + CAP);
    assert.equal(an.traffic.events.length, 1);
    assert.equal(an.traffic.events[0].kind, 'defer');
    assert.equal(an.traffic.events[0].direction, 'rx');
    assert.equal(an.traffic.events[0].bytes, THREE_GB - 1000);
    assert.ok(an.traffic.events[0].ts > 0);
    // 已落库，重启后可从 nodes 行恢复水位线
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT last_rx_total, last_rx_wm, last_ingest_ts FROM nodes WHERE id = ?').get(flowId);
    db.close();
    assert.equal(row.last_rx_total, THREE_GB);
    assert.equal(row.last_rx_wm, 1000 + CAP);
    assert.ok(row.last_ingest_ts > 0);

    /* 继续上报同样的累计值，余量每轮补记 512MiB，最终追平 */
    for (let i = 0; i < 8; i++) {
      if ((await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === flowId).traffic.pendingBytes.total === 0) break;
      assert.equal((await api('/api/ingest', { method: 'POST', token: flow.data.token, body: burst })).status, 200);
    }
    const after = await api('/api/admin/trust', { cookie });
    const an2 = after.data.nodes.find((x) => x.id === flowId);
    assert.equal(an2.traffic.pendingBytes.total, 0);
    assert.equal(an2.traffic.watermarks.rx, THREE_GB);
    assert.ok(an2.traffic.guard24h.defer >= 2);
    pub = await api('/api/trust');
    pn = pub.data.nodes.find((x) => x.id === flowId);
    assert.equal(pn.traffic.level, 'ok');
    assert.equal(pn.traffic.status, '正常');
    assert.match(pn.traffic.note, /已全部追平/);
    assert.equal(pn.level, 'ok');
    assert.ok(!pn.issues.some((i) => i.code === 'traffic_pending'));

    /* 同一 token 被多台机器交替使用：高位 1,000,000 → 低位 500,000 → 高位 1,200,000。单次回落先暂定 reset，回弹才确认 shared */
    const fault = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-共用风险' } });
    const faultId = fault.data.id;
    const first = payload('1.0.0');
    first.metrics.rxBytes = 1_000_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: fault.data.token, body: first })).status, 200);
    const bounced = payload('1.0.0');
    bounced.metrics.rxBytes = 500_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: fault.data.token, body: bounced })).status, 200);
    /* 刚回落的一次：只记暂定 reset（黄色），保留旧水位线，不能直接断言多机共用 */
    pub = await api('/api/trust');
    pn = pub.data.nodes.find((x) => x.id === faultId);
    assert.equal(pn.level, 'warn');
    assert.equal(pn.traffic.level, 'warn');
    assert.equal(pn.traffic.status, '有提示');
    assert.match(pn.traffic.note, /大幅回落/);
    assert.ok(pn.issues.some((i) => i.code === 'traffic_reset' && i.level === 'warn'));
    assert.ok(!pn.issues.some((i) => i.code === 'traffic_shared'));
    let fa = (await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === faultId);
    assert.equal(fa.traffic.guard24h.shared, 0);
    assert.equal(fa.traffic.guard24h.reset, 1);
    assert.equal(fa.traffic.events.length, 1);
    assert.equal(fa.traffic.events[0].kind, 'reset');
    assert.equal(fa.traffic.events[0].direction, 'rx');
    assert.equal(fa.traffic.events[0].bytes, 500_000);
    assert.equal(fa.traffic.watermarks.rx, 1_000_000);
    assert.equal(fa.traffic.lastTotals.rx, 500_000);
    assert.equal(pub.data.overall.level, 'warn');

    /* 另一台机器的计数器回到旧水位线以上：回弹确认 → 暂定 reset 升级为 shared，并从旧水位线之后补记 200,000 */
    const rebound = payload('1.0.0');
    rebound.metrics.rxBytes = 1_200_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: fault.data.token, body: rebound })).status, 200);
    pub = await api('/api/trust');
    pn = pub.data.nodes.find((x) => x.id === faultId);
    assert.equal(pn.level, 'bad');
    assert.equal(pn.label, '数据异常');
    assert.equal(pn.traffic.level, 'bad');
    assert.equal(pn.traffic.status, '发现异常');
    assert.match(pn.traffic.note, /共用同一 token/);
    assert.ok(pn.issues.some((i) => i.code === 'traffic_shared' && i.level === 'bad'));
    assert.equal(pub.data.overall.level, 'bad');
    fa = (await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === faultId);
    assert.equal(fa.traffic.guard24h.shared, 1);
    assert.equal(fa.traffic.guard24h.reset, 0);
    assert.equal(fa.traffic.events.length, 1);
    assert.equal(fa.traffic.events[0].kind, 'shared');
    assert.equal(fa.traffic.events[0].bytes, 500_000);
    assert.equal(fa.traffic.events[0].direction, 'rx');
    assert.equal(fa.traffic.watermarks.rx, 1_200_000);
    assert.equal(fa.traffic.lastTotals.rx, 1_200_000);

    /* 单机计数从 1,200,000 大跌到 90,000（20% 以下）→ 暂定 reset；下一轮仍在低位增长到 100,000 → 确认只是单机重置，不会升级成 shared */
    const reset = payload('1.0.0');
    reset.metrics.rxBytes = 90_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: fault.data.token, body: reset })).status, 200);
    fa = (await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === faultId);
    assert.equal(fa.traffic.guard24h.shared, 1);
    assert.equal(fa.traffic.guard24h.reset, 1);
    assert.ok(fa.traffic.events.some((e) => e.kind === 'reset'));
    assert.equal(fa.traffic.watermarks.rx, 1_200_000);
    assert.equal(fa.traffic.lastTotals.rx, 90_000);
    const stillLow = payload('1.0.0');
    stillLow.metrics.rxBytes = 100_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: fault.data.token, body: stillLow })).status, 200);
    fa = (await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === faultId);
    assert.equal(fa.traffic.guard24h.shared, 1);
    assert.equal(fa.traffic.guard24h.reset, 1);
    assert.equal(fa.traffic.watermarks.rx, 100_000);
    assert.equal(fa.traffic.lastTotals.rx, 100_000);
    assert.equal(fa.traffic.pendingBytes.total, 0);

    /* 累计值只回落 0.1%（网卡/接口计数抖动或单接口重置）：只记 drift 提示，不误报疑似共用 token */
    const driftNode = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-小幅回落' } });
    const driftId = driftNode.data.id;
    const d1 = payload('1.0.0'); d1.metrics.rxBytes = 1_000_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: driftNode.data.token, body: d1 })).status, 200);
    const d2 = payload('1.0.0'); d2.metrics.rxBytes = 999_000;
    assert.equal((await api('/api/ingest', { method: 'POST', token: driftNode.data.token, body: d2 })).status, 200);
    pub = await api('/api/trust');
    pn = pub.data.nodes.find((x) => x.id === driftId);
    assert.equal(pn.level, 'warn');
    assert.equal(pn.label, '基本可信');
    assert.equal(pn.traffic.level, 'warn');
    assert.equal(pn.traffic.status, '有提示');
    assert.match(pn.traffic.note, /小幅回落/);
    assert.ok(pn.issues.some((i) => i.code === 'traffic_drift' && i.level === 'warn'));
    assert.ok(!pn.issues.some((i) => i.code === 'traffic_shared'));
    const da = (await api('/api/admin/trust', { cookie })).data.nodes.find((x) => x.id === driftId);
    assert.equal(da.traffic.guard24h.shared, 0);
    assert.equal(da.traffic.guard24h.drift, 1);
    assert.equal(da.traffic.events[0].kind, 'drift');
    assert.equal(da.traffic.events[0].bytes, 999_000);
    assert.equal(da.traffic.pendingBytes.total, 0);
  });

  it('数据可信度：近 30 天原始样本覆盖不足会单独提示', async () => {
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-历史不足' } });
    const id = created.data.id;
    const now = Math.floor(Date.now() / 1000);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE nodes SET created_at = ? WHERE id = ?').run(now - 2 * 86400, id);
    const ins = db.prepare('INSERT OR IGNORE INTO metrics(node_id, ts) VALUES(?,?)');
    db.exec('BEGIN');
    for (let t = now - 86400; t <= now; t += 60) ins.run(id, t);
    db.prepare(`INSERT OR IGNORE INTO metrics_hours(node_id, hour)
      SELECT DISTINCT node_id, CAST(ts / 3600 AS INTEGER) FROM metrics WHERE node_id = ?`).run(id);
    db.exec('COMMIT');
    db.close();
    assert.equal((await api('/api/ingest', { method: 'POST', token: created.data.token, body: payload('1.0.0') })).status, 200);

    const pub = await api('/api/trust');
    const n = pub.data.nodes.find((x) => x.id === id);
    assert.ok(n.coverage30d.expectedDays >= 1.9 && n.coverage30d.expectedDays <= 2.1, `expectedDays=${n.coverage30d.expectedDays}`);
    assert.ok(n.coverage30d.expectedHours >= 46 && n.coverage30d.expectedHours <= 50, `expectedHours=${n.coverage30d.expectedHours}`);
    assert.equal(n.coverage30d.presentHours, 25); // 最近 24h 采样横跨 25 个自然小时桶
    assert.ok(n.coverage30d.pct >= 50 && n.coverage30d.pct <= 55, `pct=${n.coverage30d.pct}`);
    assert.equal(n.coverage30d.retentionLimited, false);
    const h = n.issues.find((i) => i.code === 'history_coverage');
    assert.ok(h);
    assert.equal(h.level, 'warn');
    assert.match(h.text, /近 30 天原始样本覆盖/);
    assert.equal(n.level, 'warn');
  });

  it('数据可信度：小时索引实时维护每小时样本数，30 天覆盖的样本数/首末时间仍与原始明细一致', async () => {
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '可信度-小时索引' } });
    assert.equal(created.status, 200);
    const id = created.data.id;
    const now = Math.floor(Date.now() / 1000);
    const hour0 = Math.floor((now - 7200) / 3600) * 3600;
    const createdAt = hour0 + 120;
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE nodes SET created_at = ? WHERE id = ?').run(createdAt, id);
    const ins = db.prepare('INSERT INTO metrics(node_id, ts, cpu) VALUES(?,?,1)');
    const hourSamples = (h) => db.prepare('SELECT samples FROM metrics_hours WHERE node_id = ? AND hour = ?').get(id, Math.floor(h / 3600));
    db.exec('BEGIN');
    ins.run(id, hour0 + 10);          // 与 created_at 同一小时、但在节点创建之前
    ins.run(id, hour0 + 20);
    ins.run(id, hour0 + 30);
    ins.run(id, createdAt);            // 创建当秒的首条样本
    ins.run(id, createdAt + 60);
    ins.run(id, hour0 + 3600 + 10);    // 下一个小时两条
    ins.run(id, hour0 + 3600 + 20);
    db.exec('COMMIT');
    assert.deepEqual({ ...hourSamples(hour0) }, { samples: 5 });
    assert.deepEqual({ ...hourSamples(hour0 + 3600) }, { samples: 2 });

    /* 同一秒重复覆盖不算新样本；删除一条样本后计数回落，清空的小时行一起移除 */
    db.prepare(`INSERT INTO metrics(node_id, ts, cpu) VALUES(?,?,?)
      ON CONFLICT(node_id, ts) DO UPDATE SET cpu = excluded.cpu`).run(id, createdAt, 2);
    assert.equal(hourSamples(hour0).samples, 5);
    db.prepare('DELETE FROM metrics WHERE node_id = ? AND ts = ?').run(id, hour0 + 3600 + 20);
    assert.equal(hourSamples(hour0 + 3600).samples, 1);
    db.prepare('DELETE FROM metrics WHERE node_id = ? AND ts = ?').run(id, hour0 + 3600 + 10);
    assert.equal(hourSamples(hour0 + 3600), undefined);
    db.close();

    /* 上报只新增当前这一条；可信度统计的样本数应只覆盖 [created_at, now]，不能把创建前同小时的旧样本算进去 */
    assert.equal((await api('/api/ingest', { method: 'POST', token: created.data.token, body: payload('1.0.0') })).status, 200);
    const pub = await api('/api/trust');
    assert.equal(pub.status, 200);
    const n = pub.data.nodes.find((x) => x.id === id);
    assert.ok(n);
    const c30 = n.coverage30d;
    const expectedSamples = 2 + 1; // 创建当秒、创建后 60s 各一条，加上本轮上报的一条
    assert.equal(c30.samples, expectedSamples);
    assert.equal(c30.firstTs, createdAt);
    assert.ok(c30.lastTs >= createdAt);
    assert.equal(c30.retentionLimited, false);
    assert.equal(c30.presentHours, 2); // 创建所在小时 + 当前上报小时（上面已删空下一个小时）
    await sleep(1100); // 下一轮上报落在新的秒，确保是两条不同的原始样本
    assert.equal((await api('/api/ingest', { method: 'POST', token: created.data.token, body: payload('1.0.0') })).status, 200);
    const again = (await api('/api/trust')).data.nodes.find((x) => x.id === id);
    assert.equal(again.coverage30d.samples, expectedSamples + 1);

    /* 删除节点时级联清理小时索引（先清掉第一个小时里创建前的旧样本，避免干扰预期） */
    const db2 = new DatabaseSync(dbPath);
    db2.exec('PRAGMA busy_timeout = 5000');
    db2.prepare('DELETE FROM metrics WHERE node_id = ? AND ts < ?').run(id, createdAt);
    db2.close();
    assert.equal((await api(`/api/admin/nodes/${id}`, { method: 'DELETE', cookie })).status, 200);
    const db3 = new DatabaseSync(dbPath);
    db3.exec('PRAGMA busy_timeout = 5000');
    assert.equal(db3.prepare('SELECT COUNT(*) AS c FROM metrics_hours WHERE node_id = ?').get(id).c, 0);
    db3.close();
  });

  it('数据可信度：关闭公开访问后接口需要登录', async () => {
    try {
      const off = await api('/api/admin/settings', { method: 'PATCH', cookie, body: { publicAccess: false } });
      assert.equal(off.status, 200);
      assert.equal((await api('/api/trust')).status, 401);
      assert.equal((await api('/api/trust', { cookie })).status, 200);
      assert.equal((await api('/api/admin/trust', { cookie })).status, 200);
    } finally {
      const on = await api('/api/admin/settings', { method: 'PATCH', cookie, body: { publicAccess: true } });
      assert.equal(on.status, 200);
    }
    assert.equal((await api('/api/trust')).status, 200);
  });

  it('隐私：未登录的节点列表/详情不返回 IPv4、IPv6，登录后和管理接口仍可见', async () => {
    const secretIp4 = '203.0.113.77';
    const secretIp6 = '2001:db8::77';
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '隐私-IP分层' } });
    assert.equal(created.status, 200);
    const id = created.data.id;
    const report = payload('1.0.0');
    report.meta.ip4 = secretIp4;
    report.meta.ip6 = secretIp6;
    assert.equal((await api('/api/ingest', { method: 'POST', token: created.data.token, body: report })).status, 200);

    /* 公开访问开启时的未登录访客：国家码仍可由服务端推断，但 IP 字段必须为空、原始 IP 不得出现在响应文本中 */
    const publicList = await api('/api/nodes');
    assert.equal(publicList.status, 200);
    const publicNode = publicList.data.nodes.find((x) => x.id === id);
    assert.ok(publicNode);
    assert.equal(publicNode.ip4, '');
    assert.equal(publicNode.ip6, '');
    assert.ok(!publicList.text.includes(secretIp4), '公开节点列表不得包含 IPv4');
    assert.ok(!publicList.text.includes(secretIp6), '公开节点列表不得包含 IPv6');
    const publicDetail = await api(`/api/node/${id}`);
    assert.equal(publicDetail.status, 200);
    assert.equal(publicDetail.data.node.ip4, '');
    assert.equal(publicDetail.data.node.ip6, '');
    assert.ok(!publicDetail.text.includes(secretIp4), '公开节点详情不得包含 IPv4');
    assert.ok(!publicDetail.text.includes(secretIp6), '公开节点详情不得包含 IPv6');
    /* 已登录用户的只读接口与管理员接口仍返回真实 IP，便于后台排查与本人查看 */
    const authedList = await api('/api/nodes', { cookie });
    const authedNode = authedList.data.nodes.find((x) => x.id === id);
    assert.equal(authedNode.ip4, secretIp4);
    assert.equal(authedNode.ip6, secretIp6);
    const authedDetail = await api(`/api/node/${id}`, { cookie });
    assert.equal(authedDetail.data.node.ip4, secretIp4);
    assert.equal(authedDetail.data.node.ip6, secretIp6);
    const adminList = await api('/api/admin/nodes', { cookie });
    const adminNode = adminList.data.nodes.find((x) => x.id === id);
    assert.equal(adminNode.ip4, secretIp4);
    assert.equal(adminNode.ip6, secretIp6);
    assert.ok(adminNode.token);

    /* 未登录前台详情不渲染 IP 行，只显示需要登录 */
    const app = await api('/app.js');
    assert.match(app.text, /IPv4 \/ IPv6 地址/);
    assert.match(app.text, /登录后可见/);
    assert.equal((await api(`/api/admin/nodes/${id}`, { method: 'DELETE', cookie })).status, 200);
  });

  it('毛玻璃样式只淡化未点亮格，延迟点阵档色与前面的延迟数字对应', async () => {
    const css = (await api('/style.css')).text;
    /* 回归：body.glass .dots span 的优先级曾高于 .dots span.on，把已点亮的延迟与资源格全刷成灰色底槽 */
    assert.match(css, /body\.glass \.dots span:not\(\.on\)\{background:rgba\(16,24,40,\.12\)\}/);
    assert.doesNotMatch(css, /body\.glass \.dots span\{/);
    assert.match(css, /\.dots span\.on\{background:var\(--dot\)\}/);
    assert.match(css, /\.dots\[data-kind="lat"\]\{--dot:#6fb96b\}/);
    assert.match(css, /\.dots\.warn\{--dot:#e9a13b\}/);
    assert.match(css, /\.dots\.bad\{--dot:#e5484d\}/);
    const app = (await api('/app.js')).text;
    /* 首屏渲染与 5s 原地刷新都要把延迟档位应用到点阵，不能一直用默认绿色 */
    assert.match(app, /const latDotLevel = \(n, p\) => \{/);
    assert.match(app, /cls === 'mid' \? 'warn' : cls === 'bad' \? 'bad' : ''/);
    assert.match(app, /dotsHTML\(latPct\(p\), 'lat', latDotLevel\(n, p\)\)/);
    assert.match(app, /paintDots\(row\.querySelector\('\.dots'\), latPct\(p\), latDotLevel\(n, p\)\)/);
  });
});

describe('NodeLens v1.2 流量水位线持久化', () => {
  let proc, base, tmpDir, cookie, nodeId, nodeToken;
  const port = 30000 + Math.floor(Math.random() * 15000);

  async function api(pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    const r = await fetch(base + pathname, {
      method: opts.method || 'GET', headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers };
  }
  async function startServer() {
    let logs = '';
    proc = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpDir, ADMIN_USER: 'admin', ADMIN_PASS: PASSWORD, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { logs += d; });
    proc.stderr.on('data', (d) => { logs += d; });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* 等待启动 */ }
      await sleep(100);
    }
    throw new Error('server did not start:\n' + logs);
  }
  async function stopServer() {
    if (proc && proc.exitCode === null) {
      proc.kill();
      await Promise.race([once(proc, 'exit'), sleep(3000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
  }
  function ingestBody(rx) {
    return {
      agent: 2, agentVersion: '1.0.0',
      meta: { name: '重启测试', os: 'Linux', kernel: '6.8', virt: 'kvm', cpuModel: 'x', cores: 1, memTotalMb: 1024, diskTotalGb: 20, ip4: '192.0.2.20', timezone: 'Asia/Shanghai' },
      /* 速率上限项 (netRxKbps × 8192 / 8 × span × 4) 在重启间隔为数秒时仍低于固定下限 512MiB，
         让分批补记的每轮上限稳定等于 CAP；若用 100000 KB/s，跨 2 秒重启会多算一截、让断言随 CI 耗时抖动 */
      metrics: { cpu: 1, load1: 0.1, load5: 0.1, load15: 0.1, memUsedMb: 100, swapUsedMb: 0, diskUsedGb: 1, netRxKbps: 1000, netTxKbps: 1, rxBytes: rx, txBytes: 0, uptimeS: 100 },
      probes: [],
    };
  }

  after(async () => {
    await stopServer();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('容器重启后恢复上次累计值与水位线，待补记余量继续分批入账', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodelens-restart-'));
    base = `http://127.0.0.1:${port}`;
    await startServer();
    const login = await api('/api/login', { method: 'POST', body: { username: 'admin', password: PASSWORD } });
    cookie = login.headers.getSetCookie()[0].split(';')[0];
    const created = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '重启测试' } });
    nodeId = created.data.id; nodeToken = created.data.token;

    const CAP = 512 * 1024 * 1024;
    const THREE_GB = 3 * 1024 ** 3;
    assert.equal((await api('/api/ingest', { method: 'POST', token: nodeToken, body: ingestBody(1000) })).status, 200);
    assert.equal((await api('/api/ingest', { method: 'POST', token: nodeToken, body: ingestBody(THREE_GB) })).status, 200);
    let adm = await api('/api/admin/trust', { cookie });
    let before = adm.data.nodes.find((n) => n.id === nodeId);
    assert.equal(before.traffic.pendingBytes.rx, THREE_GB - (1000 + CAP));
    assert.equal(before.traffic.watermarks.rx, 1000 + CAP);
    assert.equal(before.traffic.guard24h.defer, 1);

    await stopServer();
    await sleep(1100); // 让重启后的上报落在新的秒
    await startServer();
    assert.equal((await api('/api/ingest', { method: 'POST', token: nodeToken, body: ingestBody(THREE_GB) })).status, 200);

    adm = await api('/api/admin/trust', { cookie });
    const after = adm.data.nodes.find((n) => n.id === nodeId);
    // 若重启丢了内存状态，这次会被当成首次上报（增量 0、待补记清零）；正确行为是接着上次水位再记一个上限
    assert.equal(after.traffic.guard24h.defer, 2);
    assert.equal(after.traffic.watermarks.rx, 1000 + 2 * CAP);
    assert.ok(after.traffic.pendingBytes.rx > 0);
    assert.ok(after.traffic.pendingBytes.rx < before.traffic.pendingBytes.rx);
    assert.equal(after.traffic.pendingBytes.rx, THREE_GB - (1000 + 2 * CAP));
    const db = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    const row = db.prepare('SELECT last_rx_total, last_rx_wm FROM nodes WHERE id = ?').get(nodeId);
    db.close();
    assert.equal(row.last_rx_total, THREE_GB);
    assert.equal(row.last_rx_wm, 1000 + 2 * CAP);
  });
});

describe('NodeLens v1.3 Telegram 告警', () => {
  let proc, base, tmpDir, cookie, mock, logs = '';
  let telegramSeen = [];
  let telegramFail = false;
  let offlineId, offlineToken, offlineReport;
  const TG_TOKEN = '123456789:AAH_nodelens_test_token_abcdefghijklmnopqrstuv';
  const TG_CHAT = '-1001234567890';
  const port = 45000 + Math.floor(Math.random() * 10000);

  async function api(pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    const r = await fetch(base + pathname, {
      method: opts.method || 'GET', headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, text, headers: r.headers };
  }

  async function waitFor(fn, timeout = 4000, label = 'condition') {
    const t0 = Date.now();
    let lastErr;
    while (Date.now() - t0 < timeout) {
      try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
      await sleep(50);
    }
    throw new Error(`timeout waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
  }

  function makeReport(name, opts = {}) {
    return {
      agent: 2, agentVersion: '1.0.0',
      meta: {
        name, os: 'Linux', kernel: '6.8', virt: 'kvm', cpuModel: 'Alert Test CPU', cores: 1,
        memTotalMb: 1024, diskTotalGb: 20, ip4: '192.0.2.30', timezone: 'Asia/Shanghai',
      },
      metrics: {
        cpu: opts.cpu ?? 10, load1: opts.load1 ?? 0.1, load5: 0.1, load15: 0.1,
        memUsedMb: opts.memUsedMb ?? 256, swapUsedMb: 0, diskUsedGb: opts.diskUsedGb ?? 5,
        netRxKbps: 10, netTxKbps: 5, rxBytes: opts.rxBytes ?? 1000, txBytes: opts.txBytes ?? 500,
        uptimeS: opts.uptimeS ?? 100,
      },
      probes: [],
    };
  }

  async function createAndIngest(name, opts = {}) {
    const c = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name } });
    assert.equal(c.status, 200);
    const report = makeReport(name, opts);
    const ing = await api('/api/ingest', { method: 'POST', token: c.data.token, body: report });
    assert.equal(ing.status, 200);
    return { id: c.data.id, token: c.data.token, report };
  }

  async function history(rule) {
    const r = await api('/api/admin/alerts', { cookie });
    return r.data.history.filter((x) => !rule || x.rule === rule);
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodelens-alerts-'));
    mock = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== `/bot${TG_TOKEN}/sendMessage`) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end('{"ok":false,"description":"not found"}');
        }
        let body = {};
        try { body = JSON.parse(raw); } catch { /* keep empty */ }
        if (telegramFail) {
          telegramSeen.push({ url: req.url, body, failed: true, at: Date.now() });
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, description: 'mock telegram unavailable' }));
        }
        telegramSeen.push({ url: req.url, body, at: Date.now() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: telegramSeen.length } }));
      });
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const mockPort = mock.address().port;
    base = `http://127.0.0.1:${port}`;
    proc = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpDir,
        ADMIN_USER: 'admin', ADMIN_PASS: PASSWORD,
        ALERT_TICK_MS: '70', TELEGRAM_API_BASE: `http://127.0.0.1:${mockPort}`, NODE_NO_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => { logs += d; });
    proc.stderr.on('data', (d) => { logs += d; });
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { up = (await fetch(base + '/api/health')).ok; } catch { /* wait */ }
      if (!up) await sleep(100);
    }
    if (!up) throw new Error('server did not start:\n' + logs);
    const login = await api('/api/login', { method: 'POST', body: { username: 'admin', password: PASSWORD } });
    cookie = login.headers.getSetCookie()[0].split(';')[0];
  });

  after(async () => {
    if (proc && proc.exitCode === null) {
      proc.kill();
      await Promise.race([once(proc, 'exit'), sleep(3000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    if (mock) await new Promise((resolve) => mock.close(resolve));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('告警配置需要管理员、校验参数、Token 只写不回读，并支持测试通知与失败记录', async () => {
    assert.equal((await api('/api/admin/alerts')).status, 401);
    assert.equal((await api('/api/admin/alerts', { method: 'PATCH', body: { enabled: true } })).status, 401);
    assert.equal((await api('/api/admin/alerts/test', { method: 'POST', body: {} })).status, 401);
    let st = await api('/api/admin/alerts', { cookie });
    assert.equal(st.status, 200);
    assert.equal(st.data.config.enabled, false);
    assert.equal(st.data.config.botTokenSet, false);
    assert.equal(st.data.config.botToken, undefined);
    assert.deepEqual(st.data.history, []);

    assert.equal((await api('/api/admin/alerts', { method: 'PATCH', cookie, body: { enabled: true } })).status, 400);
    assert.equal((await api('/api/admin/alerts', { method: 'PATCH', cookie, body: { enabled: false, botToken: 'bad' } })).status, 400);
    assert.equal((await api('/api/admin/alerts', { method: 'PATCH', cookie, body: { chatId: 'bad chat id' } })).status, 400);
    assert.equal((await api('/api/admin/alerts', { method: 'PATCH', cookie, body: { cpuPct: 0 } })).status, 400);
    assert.equal((await api('/api/admin/alerts/test', { method: 'POST', cookie, body: {} })).status, 400);

    const saved = await api('/api/admin/alerts', { method: 'PATCH', cookie, body: {
      enabled: true, botToken: TG_TOKEN, chatId: TG_CHAT,
      offlineEnabled: true, offlineSec: 60,
      cpuEnabled: true, cpuPct: 50,
      memEnabled: true, memPct: 80,
      diskEnabled: true, diskPct: 80,
      loadEnabled: true, loadPerCore: 1.5,
      trustEnabled: true, sustainSec: 1, repeatSec: 0,
    } });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.config.botToken, undefined);
    assert.equal(saved.data.config.botTokenSet, true);
    assert.equal(saved.data.config.active, true);
    assert.ok(!saved.text.includes(TG_TOKEN), '保存响应不得回显 Bot Token');
    const got = await api('/api/admin/alerts', { cookie });
    assert.ok(!got.text.includes(TG_TOKEN), '查询响应不得回显 Bot Token');
    assert.equal(got.data.config.chatId, TG_CHAT);
    assert.equal(got.data.config.cpuPct, 50);

    /* 不重复提交 Token 再次保存其他字段，已存 Token 保持有效 */
    const patch2 = await api('/api/admin/alerts', { method: 'PATCH', cookie, body: { repeatSec: 0 } });
    assert.equal(patch2.status, 200);
    assert.equal(patch2.data.config.botTokenSet, true);

    telegramSeen = [];
    const sent = await api('/api/admin/alerts/test', { method: 'POST', cookie, body: {} });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.ok, true);
    assert.equal(telegramSeen.length, 1);
    assert.equal(telegramSeen[0].url, `/bot${TG_TOKEN}/sendMessage`);
    assert.equal(telegramSeen[0].body.chat_id, TG_CHAT);
    assert.match(telegramSeen[0].body.text, /测试通知/);
    assert.equal(telegramSeen[0].body.disable_web_page_preview, true);
    assert.ok(!sent.text.includes(TG_TOKEN));
    let h = await history('test');
    assert.equal(h[0].action, 'test');
    assert.equal(h[0].status, 'sent');
    assert.equal(h[0].nodeName, '');

    telegramFail = true;
    telegramSeen = [];
    try {
      const failed = await api('/api/admin/alerts/test', { method: 'POST', cookie, body: {} });
      assert.equal(failed.status, 502);
      assert.match(failed.data.error, /mock telegram unavailable/);
      assert.ok(!failed.text.includes(TG_TOKEN));
    } finally { telegramFail = false; }
    h = await history('test');
    assert.equal(h[0].status, 'failed');
    assert.match(h[0].error, /mock telegram unavailable/);
    assert.equal(h[1].status, 'sent');
  });

  it('节点离线只告警一次，恢复上报后发恢复通知且不重复', async () => {
    telegramSeen = [];
    const n = await createAndIngest('告警-离线');
    offlineId = n.id; offlineToken = n.token; offlineReport = n.report;
    const db = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 300, offlineId);
    db.close();
    await waitFor(async () => (await history('offline')).some((x) => x.action === 'firing' && x.status === 'sent' && x.nodeId === offlineId), 4000, 'offline firing');
    assert.equal(telegramSeen.length, 1);
    assert.match(telegramSeen[0].body.text, /节点离线/);
    assert.match(telegramSeen[0].body.text, /告警-离线/);
    assert.match(telegramSeen[0].body.text, /未收到上报/);
    assert.equal((await history('offline')).filter((x) => x.action === 'firing' && x.status === 'sent' && x.nodeId === offlineId).length, 1);
    await sleep(450);
    assert.equal(telegramSeen.length, 1, '同一离线 episode 在 repeatSec=0 时不得重复发送');

    assert.equal((await api('/api/ingest', { method: 'POST', token: offlineToken, body: offlineReport })).status, 200);
    await waitFor(async () => (await history('offline')).some((x) => x.action === 'resolved' && x.status === 'sent' && x.nodeId === offlineId), 4000, 'offline recovery');
    assert.equal(telegramSeen.length, 2);
    assert.match(telegramSeen[1].body.text, /恢复 · 节点离线/);
    assert.match(telegramSeen[1].body.text, /已恢复上报/);
    await sleep(350);
    assert.equal(telegramSeen.length, 2, '恢复通知也不得重复发送');
    const db2 = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db2.exec('PRAGMA busy_timeout = 5000');
    assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM alert_state WHERE node_id = ? AND rule = 'offline'").get(offlineId).c, 0);
    db2.close();
  });

  it('CPU 超阈值需持续达到 sustainSec 才告警，可按 repeatSec 重复提醒，恢复后立即通知', async () => {
    const cfg = await api('/api/admin/alerts', { method: 'PATCH', cookie, body: {
      enabled: true, offlineEnabled: false, cpuEnabled: true, cpuPct: 50,
      memEnabled: false, diskEnabled: false, loadEnabled: false, trustEnabled: false,
      sustainSec: 1, repeatSec: 1,
    } });
    assert.equal(cfg.status, 200);
    await sleep(150);
    telegramSeen = [];
    const high = { ...offlineReport, metrics: { ...offlineReport.metrics, cpu: 80 } };
    assert.equal((await api('/api/ingest', { method: 'POST', token: offlineToken, body: high })).status, 200);
    await sleep(380);
    assert.equal(telegramSeen.length, 0, '持续不足 sustainSec 时不应提前告警');
    await waitFor(() => telegramSeen.length >= 1, 3000, 'sustained CPU firing');
    assert.match(telegramSeen[0].body.text, /CPU 使用率过高/);
    assert.match(telegramSeen[0].body.text, /告警-离线/);
    assert.match(telegramSeen[0].body.text, /80\.0%（阈值 50%）/);
    await waitFor(() => telegramSeen.length >= 2, 3000, 'repeated CPU reminder');
    assert.match(telegramSeen[1].body.text, /CPU 使用率过高/);
    assert.ok(telegramSeen[1].at - telegramSeen[0].at >= 850, '重复提醒间隔应接近 repeatSec');
    const firingCount = (await history('cpu')).filter((x) => x.nodeId === offlineId && x.action === 'firing' && x.status === 'sent').length;
    assert.ok(firingCount >= 2);

    const low = { ...offlineReport, metrics: { ...offlineReport.metrics, cpu: 20 } };
    assert.equal((await api('/api/ingest', { method: 'POST', token: offlineToken, body: low })).status, 200);
    await waitFor(async () => (await history('cpu')).some((x) => x.nodeId === offlineId && x.action === 'resolved' && x.status === 'sent'), 3000, 'CPU recovery');
    assert.match(telegramSeen[telegramSeen.length - 1].body.text, /恢复 · CPU 使用率过高/);
    assert.match(telegramSeen[telegramSeen.length - 1].body.text, /20\.0%（阈值 50%）/);
    const countAfterRecovery = telegramSeen.length;
    await sleep(1200);
    assert.equal(telegramSeen.length, countAfterRecovery, '恢复后不应再重复发送 CPU 告警');
  });

  it('可信度变为数据异常（疑似共用 token）时告警，解除后发送恢复通知', async () => {
    const cfg = await api('/api/admin/alerts', { method: 'PATCH', cookie, body: {
      enabled: true, offlineEnabled: false, cpuEnabled: false, memEnabled: false,
      diskEnabled: false, loadEnabled: false, trustEnabled: true,
      sustainSec: 0, repeatSec: 0,
    } });
    assert.equal(cfg.status, 200);
    await sleep(150);
    telegramSeen = [];
    const c = await api('/api/admin/nodes', { method: 'POST', cookie, body: { name: '告警-可信度' } });
    assert.equal(c.status, 200);
    const id = c.data.id, token = c.data.token;
    const sendRx = (rx) => api('/api/ingest', { method: 'POST', token, body: makeReport('告警-可信度', { rxBytes: rx, txBytes: 1000 }) });
    assert.equal((await sendRx(1_000_000)).status, 200);
    assert.equal((await sendRx(500_000)).status, 200);   // 暂定 reset
    assert.equal((await sendRx(1_200_000)).status, 200); // 回弹确认 shared → 可信度 bad
    await waitFor(async () => (await history('trust')).some((x) => x.nodeId === id && x.action === 'firing' && x.status === 'sent'), 4000, 'trust firing');
    assert.ok(telegramSeen.length >= 1);
    assert.match(telegramSeen[0].body.text, /数据可信度异常/);
    assert.match(telegramSeen[0].body.text, /告警-可信度/);
    assert.match(telegramSeen[0].body.text, /疑似多台机器共用同一 token/);
    await sleep(300);
    assert.equal((await history('trust')).filter((x) => x.nodeId === id && x.action === 'firing' && x.status === 'sent').length, 1);

    /* 仅测试库：清掉该节点的事件台账，再上报同累计值触发缓存刷新，可信度恢复 */
    const db = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('DELETE FROM traffic_events WHERE node_id = ?').run(id);
    db.close();
    assert.equal((await sendRx(1_200_000)).status, 200);
    await waitFor(async () => (await history('trust')).some((x) => x.nodeId === id && x.action === 'resolved' && x.status === 'sent'), 4000, 'trust recovery');
    assert.match(telegramSeen[telegramSeen.length - 1].body.text, /恢复 · 数据可信度异常/);
    assert.match(telegramSeen[telegramSeen.length - 1].body.text, /当前等级：可信/);
  });

  it('告警发送失败不会误记为已发：记录失败，60 秒冷却后重试成功，再进行正常去重', async () => {
    const cfg = await api('/api/admin/alerts', { method: 'PATCH', cookie, body: {
      enabled: true, offlineEnabled: true, offlineSec: 60,
      cpuEnabled: false, memEnabled: false, diskEnabled: false, loadEnabled: false,
      trustEnabled: false, sustainSec: 0, repeatSec: 0,
    } });
    assert.equal(cfg.status, 200);
    await sleep(150);
    telegramSeen = [];
    const beforeSent = (await history('offline')).filter((x) => x.nodeId === offlineId && x.action === 'firing' && x.status === 'sent').length;
    const beforeFailed = (await history('offline')).filter((x) => x.nodeId === offlineId && x.action === 'firing' && x.status === 'failed').length;
    const db = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 300, offlineId);
    db.close();
    telegramFail = true;
    try {
      await waitFor(async () => (await history('offline')).filter((x) => x.nodeId === offlineId && x.action === 'firing' && x.status === 'failed').length > beforeFailed, 3000, 'failed firing log');
    } finally { telegramFail = false; }
    assert.equal(telegramSeen.length, 1);
    assert.equal(telegramSeen[0].failed, true);
    assert.match((await history('offline')).find((x) => x.nodeId === offlineId && x.status === 'failed').error, /mock telegram unavailable/);
    const db2 = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db2.exec('PRAGMA busy_timeout = 5000');
    const st1 = db2.prepare("SELECT * FROM alert_state WHERE node_id = ? AND rule = 'offline'").get(offlineId);
    assert.equal(st1.active, 1);
    assert.equal(st1.fired_at, 0, '发送失败不能记成已发，否则永远不会重试');
    assert.ok(st1.tried_at > 0);
    await sleep(350);
    assert.equal(telegramSeen.length, 1, '60 秒重试冷却内不重复请求');

    /* 仅测试加速：把 tried_at 拨回 61 秒，等待下一 tick 真正重试成功 */
    db2.prepare("UPDATE alert_state SET tried_at = tried_at - 61000 WHERE node_id = ? AND rule = 'offline'").run(offlineId);
    db2.close();
    await waitFor(async () => (await history('offline')).filter((x) => x.nodeId === offlineId && x.action === 'firing' && x.status === 'sent').length > beforeSent, 3000, 'firing retry success');
    assert.equal(telegramSeen.length, 2);
    assert.ok(!telegramSeen[1].failed);
    const db3 = new DatabaseSync(path.join(tmpDir, 'nodelens.db'));
    db3.exec('PRAGMA busy_timeout = 5000');
    const st2 = db3.prepare("SELECT * FROM alert_state WHERE node_id = ? AND rule = 'offline'").get(offlineId);
    db3.close();
    assert.equal(st2.active, 1);
    assert.ok(st2.fired_at > 0);
    await sleep(350);
    assert.equal(telegramSeen.length, 2, '重试成功后同一离线 episode 不再重复发送');
  });
});
