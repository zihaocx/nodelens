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

describe('NodeLens v1.1 integration', () => {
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
        tag_name: 'v1.2.0',
        html_url: 'https://github.com/zihaocx/nodelens/releases/tag/v1.2.0',
        name: 'NodeLens v1.2.0',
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
    assert.equal(health.data.version, '1.1.1');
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
    assert.equal(r.data.current, '1.1.1');
    assert.equal(r.data.latest, '1.2.0');
    assert.equal(r.data.hasUpdate, true);
    assert.equal(r.data.releaseUrl, 'https://github.com/zihaocx/nodelens/releases/tag/v1.2.0');
    assert.equal(r.data.notes, 'Mock release notes');
    assert.equal(r.data.upgrade, 'docker compose pull && docker compose up -d');
    assert.match(mockSeen.url, /^\/repos\/zihaocx\/nodelens\/releases\/latest$/);
    assert.equal(mockSeen.auth, 'Bearer test-token');
    assert.match(mockSeen.ua, /^NodeLens\/1\.1\.1$/);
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
});
