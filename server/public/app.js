'use strict';
/* NodeLens · 前端 */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const C = { sky: '#4aa8e0', ok: '#6fb96b', warn: '#efa24c', accent: '#2f6fed', red: '#e5484d' };
  const NET_COLORS = ['#4aa8e0', '#6fb96b', '#efa24c', '#2f6fed', '#b46bd6', '#e5484d'];
  const RANGE_LABEL = { '1h': '最近一小时', '1d': '最近一天', '1M': '最近一个月', '1Y': '最近一年' };
  const RANGE_KEYS = ['1h', '1d', '1M', '1Y'];
  const TABS = [
    { k: 'overview', t: '概况' }, { k: 'latency', t: '网络延迟' },
    { k: 'load', t: '网络负载' }, { k: 'mem', t: '内存使用' }, { k: 'disk', t: '硬盘使用' },
  ];

  const state = {
    nodes: [], node: null, tab: 'overview', ranges: {}, charts: {}, cache: new Map(),
    view: 'dash', me: null, trust: null, trustError: '',
  };

  /* ---------------- 基础工具 ---------------- */
  async function api(path, opts = {}) {
    const r = await fetch(path, { credentials: 'same-origin', ...opts });
    if (r.status === 401) { const e = new Error('unauthorized'); e.status = 401; throw e; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || '请求失败');
    return data;
  }

  /* 右上角：登录后显示用户名 + 后台/退出，访客只显示「登录」 */
  function renderUserbox(me) {
    const box = $('#userbox');
    if (!box) return;
    if (me && me.authenticated) {
      box.innerHTML = `<span>${esc(me.username)}</span>
        <a class="linkbtn" href="/admin.html">后台</a>
        <button class="linkbtn" id="logout">退出</button>`;
      $('#logout').addEventListener('click', async () => {
        await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
        location.reload();
      });
    } else {
      box.innerHTML = '<a class="linkbtn login" href="/login.html?next=/admin.html">登录</a>';
    }
  }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtSpeed = (kbps) => {
    const v = Number(kbps) || 0;
    return v >= 1024 ? (v / 1024).toFixed(1) + ' MB/s' : Math.round(v) + ' KB/s';
  };
  const fmtGb = (v) => (Number(v) >= 1024 ? (Number(v) / 1024).toFixed(2) + ' TB' : Number(v).toFixed(Number(v) < 10 ? 2 : 0) + ' GB');
  const fmtUptime = (s) => {
    s = Number(s) || 0;
    const d = Math.floor(s / 86400);
    if (d >= 1) return d + ' 天';
    const h = Math.floor(s / 3600);
    if (h >= 1) return h + ' 小时';
    return Math.max(1, Math.floor(s / 60)) + ' 分钟';
  };
  function timeAgo(ts) {
    if (!ts) return '从未';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (diff < 60) return diff + ' 秒前';
    if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
    if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
    return Math.floor(diff / 86400) + ' 天前';
  }

  const AVATAR_COLORS = ['#e03131', '#c2255c', '#e8590c', '#1971c2', '#5f3dc4', '#364fc7', '#0b7285', '#087f5b', '#495057'];
  function avatarColor(name) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }
  const initials = (name) => {
    const s = String(name || '?').trim();
    if (!s) return '?';
    if (/[\u3400-\u9fff]/.test(s)) return s.match(/[\u3400-\u9fff]/)[0];
    return s.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  };
  /* 有国家代码就显示国旗，识别不出来退回首字母小方块 */
  const flagImg = (n) => (n.country
    ? `<img src="/flags/${esc(n.country)}.svg" alt="${esc(n.country)}" loading="lazy">`
    : esc(initials(n.name)));
  const avatarHTML = (n) => `<span class="avatar${n.country ? ' flag' : ''}" style="background:${n.country ? '#fff' : avatarColor(n.name)}">${flagImg(n)}</span>`;

  /* 平滑：三点滑动平均 + 邻点压角，把上报噪声磨圆 */
  function smooth(arr) {
    if (!arr || arr.length < 3) return arr || [];
    const a = arr.map((v) => (v == null ? null : Number(v)));
    const out = a.slice();
    for (let i = 0; i < a.length; i++) {
      let sum = 0, cnt = 0;
      for (let j = Math.max(0, i - 1); j <= Math.min(a.length - 1, i + 1); j++) {
        if (a[j] == null) continue;
        sum += a[j]; cnt++;
      }
      out[i] = cnt ? sum / cnt : null;
    }
    for (let i = 1; i < out.length - 1; i++) {
      if (out[i - 1] == null || out[i + 1] == null) continue;
      out[i] = (out[i - 1] + out[i] * 2 + out[i + 1]) / 4;
    }
    return out;
  }

  /* ---------------- 时钟 ---------------- */
  const tick = () => { const el = $('#s-clock'); if (el) el.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); };
  tick();
  setInterval(tick, 1000);

  /* ---------------- 数据缓存 ---------------- */
  function getSeries(id, range) {
    const key = `s|${id}|${range}`;
    if (!state.cache.has(key)) {
      state.cache.set(key, api(`/api/node/${id}/series?range=${range}`).catch((e) => { state.cache.delete(key); throw e; }));
    }
    return state.cache.get(key);
  }
  const clearCache = () => state.cache.clear();

  /* ================= 数据可信度（公开版） ================= */
  const TRUST_LABEL = { ok: '数据可信', warn: '部分数据有缺口', bad: '发现数据异常' };
  const trustNode = (id) => ((state.trust && state.trust.nodes) || []).find((n) => n.id === id) || null;
  const fmtSize = (bytes) => {
    const n = Math.max(0, Number(bytes) || 0);
    if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + ' TB';
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return Math.round(n) + ' B';
  };
  const fmtDur = (sec) => {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 60) return sec + ' 秒';
    const m = Math.floor(sec / 60);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60), rm = m % 60;
    if (h < 24) return rm ? `${h} 小时 ${rm} 分钟` : `${h} 小时`;
    const d = Math.floor(h / 24), rh = h % 24;
    return rh ? `${d} 天 ${rh} 小时` : `${d} 天`;
  };
  const fmtDateTime = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const fmtShortTime = (ts) => {
    const d = new Date(ts * 1000);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  function trustBarHTML() {
    if (!state.trust) {
      if (state.trustError) {
        return `<a class="trustbar loading" id="trustPill" href="#/trust"><span class="tb-ico">?</span>
          <span class="tb-main"><b>数据可信度</b><span>暂时无法获取诊断结果</span></span><span class="tb-more">查看诊断 →</span></a>`;
      }
      return `<a class="trustbar loading" id="trustPill" href="#/trust"><span class="tb-ico">…</span>
        <span class="tb-main"><b>数据可信度</b><span>正在检查数据完整性…</span></span><span class="tb-more">查看诊断 →</span></a>`;
    }
    const o = state.trust.overall || { level: 'warn', label: '部分数据有缺口', summary: '' };
    const ico = o.level === 'ok' ? '✓' : o.level === 'bad' ? '!' : '△';
    return `<a class="trustbar level-${esc(o.level)}" id="trustPill" href="#/trust" title="查看数据覆盖、上报节奏与流量台账诊断">
      <span class="tb-ico">${ico}</span>
      <span class="tb-main"><b>${esc(TRUST_LABEL[o.level] || o.label)}</b><span>${esc(o.summary || '')}</span></span>
      <span class="tb-more">查看诊断 →</span></a>`;
  }
  function trustMiniHTML(id) {
    const t = trustNode(id);
    return `<span class="tmin ${t ? esc(t.level) : 'loading'}" data-trust-node="${id}" title="${esc(t ? t.summary : '数据可信度加载中')}">${t ? esc(t.label) : '…'}</span>`;
  }
  function applyTrustUI() {
    const pill = document.getElementById('trustPill');
    if (pill) pill.outerHTML = trustBarHTML();
    const chip = document.getElementById('detailTrustChip');
    if (chip && state.node) {
      const t = trustNode(state.node.id);
      if (t) {
        chip.className = 'chip trust-chip ' + t.level;
        chip.textContent = '数据可信度：' + t.label;
        chip.title = t.summary + '（点击查看诊断）';
      }
    }
    document.querySelectorAll('[data-trust-node]').forEach((el) => {
      const t = trustNode(Number(el.dataset.trustNode));
      if (!t) return;
      el.className = 'tmin ' + t.level;
      el.textContent = t.label;
      el.title = t.summary;
    });
  }
  let trustInFlight = null;
  function fetchTrust() {
    if (trustInFlight) return trustInFlight;
    trustInFlight = api('/api/trust').then((data) => {
      state.trust = data;
      state.trustError = '';
      applyTrustUI();
      return data;
    }).catch((err) => {
      state.trustError = err.message || '加载失败';
      applyTrustUI();
      throw err;
    }).finally(() => { trustInFlight = null; });
    return trustInFlight;
  }

  /* ================= 顶部统计 ================= */
  function updateTopbar() {
    const list = state.nodes || [];
    const online = list.filter((n) => n.online).length;
    const traffic = list.reduce((s, n) => s + (n.monthRxGb || 0) + (n.monthTxGb || 0), 0);
    const a = document.getElementById('s-online'); if (a) a.textContent = online;
    const b = document.getElementById('s-total'); if (b) b.textContent = list.length;
    const c = document.getElementById('s-traffic'); if (c) c.textContent = fmtGb(traffic);
  }

  /* ================= 仪表盘 ================= */
  async function loadNodes() {
    const data = await api('/api/nodes');
    state.nodes = data.nodes;
    return data;
  }

  /* 仪表盘：结构只建一次，刷新只改文字和进度条宽度。
     整块 innerHTML 重建会让毛玻璃（backdrop-filter）图层被销毁再创建，
     Chromium 下每 5 秒刷新时会闪一下白块——这里改成原地更新。 */
  const DASH = { key: '', cards: new Map(), kpi: null };
  const dashKey = (list) => list.map((n) => n.id + ':' + n.name).join('|');

  /* ---------- 节点卡片（参考 MyNodeQuery 的移动端卡片：2×2 点阵指标 + 实时 + 延迟行） ---------- */
  const DOTS = 16;
  const ICONS = {
    cpu: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.25"><rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.4"/><path d="M6.2 1.6v2.2M9.8 1.6v2.2M6.2 12.2v2.2M9.8 12.2v2.2M1.6 6.2h2.2M1.6 9.8h2.2M12.2 6.2h2.2M12.2 9.8h2.2"/></svg>',
    mem: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.25"><rect x="2" y="4.8" width="12" height="6.4" rx="1.2"/><path d="M5 11.2v2M8 11.2v2M11 11.2v2"/></svg>',
    disk: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.25"><ellipse cx="8" cy="4.6" rx="5.6" ry="2.1"/><path d="M2.4 4.6v6.8c0 1.2 2.5 2.1 5.6 2.1s5.6-.9 5.6-2.1V4.6"/></svg>',
    load: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.25"><path d="M1.8 10.6h2.4l1.7-5.4 2 8 1.9-6.2 1.5 3.6h2.9"/></svg>',
    up: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M8 13V3.4M4.6 6.8 8 3.4l3.4 3.4"/></svg>',
    down: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M8 3v9.6M4.6 9.2 8 12.6l3.4-3.4"/></svg>',
    globe: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.25"><circle cx="8" cy="8" r="5.6"/><path d="M2.4 8h11.2M8 2.4c1.7 1.7 1.7 9.5 0 11.2M8 2.4c-1.7 1.7-1.7 9.5 0 11.2"/></svg>',
  };

  const clampPct = (p) => Math.max(0, Math.min(100, Number(p) || 0));
  const pctText = (p) => clampPct(p).toFixed(clampPct(p) < 10 ? 1 : 0) + '%';
  const gb2 = (v) => {
    const n = Number(v) || 0;
    return n >= 100 ? n.toFixed(1) : n.toFixed(2);
  };
  const num2 = (v) => (Number(v) || 0).toFixed(2);

  function dotsHTML(pct, kind, level) {
    const on = Math.round(clampPct(pct) / 100 * DOTS);
    let s = '';
    for (let i = 0; i < DOTS; i++) s += `<span${i < on ? ' class="on"' : ''}></span>`;
    return `<div class="dots${level ? ' ' + level : ''}" data-kind="${kind}">${s}</div>`;
  }

  function statCell(kind, label, pct, value, sub) {
    return `<div class="m" data-kind="${kind}">
      <div class="mrow"><span class="ml">${ICONS[kind]}${label}</span><span class="mv">${value}</span></div>
      <div class="ms">${esc(sub)}</div>
      ${dotsHTML(pct, kind)}
    </div>`;
  }

  const latText = (n, p) => (!n.online ? '—' : (p.avg == null ? '超时' : Math.round(p.avg) + ' ms'));
  const latClass = (n, p) => (!n.online || p.avg == null ? 'bad' : p.avg < 60 ? 'ok' : p.avg < 150 ? 'mid' : 'bad');
  /* 点阵与前面的延迟数字使用同一档语义色：绿=良好、黄=偏高、红=高延迟/超时/离线 */
  const latDotLevel = (n, p) => {
    const cls = latClass(n, p);
    return cls === 'mid' ? 'warn' : cls === 'bad' ? 'bad' : '';
  };
  const latPct = (p) => (p.avg == null ? 100 : Math.min(100, (p.avg / 300) * 100));

  function latencyHTML(n) {
    const rows = n.latency || [];
    const head = `<div class="lat-h"><span>网络延迟</span><em>${rows.length ? '近 30 分钟' : '后台添加目标后显示'}</em></div>`;
    if (!rows.length) return `<div class="lat">${head}</div>`;
    const body = rows.map((p) => `<div class="lat-row" data-pid="${p.id}">
        <span class="ln">${esc(p.name)}</span>
        <span class="lv ${latClass(n, p)}">${latText(n, p)}</span>
        ${dotsHTML(latPct(p), 'lat', latDotLevel(n, p))}
        <span class="lp">${n.online ? (Number(p.loss) || 0).toFixed(1) + '%' : '—'}</span>
      </div>`).join('');
    return `<div class="lat">${head}${body}</div>`;
  }

  /* 近 24 小时在线状态条：48 个 30 分钟桶，绿=全程在线、黄=部分在线、红=离线、灰=未创建/未上报 */
  const upClassOf = (v) => (v == null ? 'na' : v >= 98 ? 'up' : v > 0 ? 'partial' : 'down');
  const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  function upTitleOf(n, i) {
    const up = n.uptime;
    if (!up || !Array.isArray(up.bars)) return '';
    const v = i < up.bars.length ? up.bars[i] : null;
    const bs = new Date((up.from + i * up.bucket) * 1000);
    const be = new Date((up.from + (i + 1) * up.bucket) * 1000);
    const when = `${pad(bs.getMonth() + 1)}-${pad(bs.getDate())} ${hhmm(bs)}–${hhmm(be)}`;
    if (v == null) return `${when} · 尚无数据`;
    return `${when} · ${v >= 100 ? '全程在线' : v > 0 ? `在线 ${v}%` : '离线'}`;
  }
  function uptimeHTML(n) {
    const up = n.uptime;
    const bars = up && Array.isArray(up.bars) && up.bars.length === 48 ? up.bars : new Array(48).fill(null);
    return `<div class="upwrap">
      <div class="ub-h"><span>近 24 小时在线</span><b>${up && up.pct != null ? Number(up.pct).toFixed(1) + '%' : '—'}</b></div>
      <div class="ubes">${bars.map((v, i) => `<i class="ub ${upClassOf(up ? v : null)}" title="${esc(upTitleOf(n, i))}"></i>`).join('')}</div>
    </div>`;
  }

  function cardHTMLOf(n) {
    const loadP = n.cores ? (Number(n.load1) / n.cores) * 100 : 0;
    return `<article class="card ${n.online ? '' : 'off'}" data-id="${n.id}">
      <div class="chead">
        ${avatarHTML(n)}
        <div class="tt"><h3>${esc(n.name)}</h3><p>${esc(n.os || '未知系统')}${n.virt ? ' · ' + esc(n.virt) : ''} · ${n.cores || 0} 核</p></div>
        ${n.online ? '<span class="st on">在线</span>' : '<span class="st off">离线</span>'}
      </div>
      <div class="mgrid">
        ${statCell('mem', '内存', n.memP, pctText(n.memP), `${n.memUsedMb} MB / ${n.memTotalMb} MB`)}
        ${statCell('cpu', 'CPU', n.cpuP, pctText(n.cpuP), `${n.cores || 0} 核`)}
        ${statCell('disk', '磁盘', n.diskP, pctText(n.diskP), `${gb2(n.diskUsedGb)} / ${gb2(n.diskTotalGb)} GB`)}
        ${statCell('load', '负载', loadP, num2(n.load1), `${num2(n.load1)} / ${num2(n.load5)} / ${num2(n.load15)}`)}
      </div>
      <div class="netrow">
        <div class="nrw up"><span class="k">${ICONS.up}上行</span><b>${n.online ? fmtSpeed(n.netTxKbps) : '—'}</b><i></i><em>实时</em></div>
        <div class="nrw down"><span class="k">${ICONS.down}下行</span><b>${n.online ? fmtSpeed(n.netRxKbps) : '—'}</b><i></i><em>实时</em></div>
      </div>
      <div class="flowrow">
        <div class="out">${ICONS.globe}<span>出站</span><b>${fmtGb(n.monthTxGb)}</b></div>
        <div class="in">${ICONS.globe}<span>入站</span><b>${fmtGb(n.monthRxGb)}</b></div>
      </div>
      ${uptimeHTML(n)}
      ${latencyHTML(n)}
      <div class="cfoot">
        <span class="up-time">在线 <b>${n.online ? fmtUptime(n.uptimeS) : '—'}</b></span>
        ${trustMiniHTML(n.id)}
        <span class="sp">${n.online ? '刚刚上报' : '最后在线 ' + timeAgo(n.lastSeen)}</span>
      </div>
    </article>`;
  }

  function cardRefs(el) {
    const cells = [...el.querySelectorAll('.mgrid .m')];
    return {
      el,
      status: el.querySelector('.st'),
      cells: cells.map((c) => ({
        v: c.querySelector('.mv'), s: c.querySelector('.ms'), dots: c.querySelector('.dots'),
      })),
      up: el.querySelector('.nrw.up b'),
      down: el.querySelector('.nrw.down b'),
      out: el.querySelector('.flowrow .out b'),
      inflow: el.querySelector('.flowrow .in b'),
      upPct: el.querySelector('.ub-h b'),
      ubars: [...el.querySelectorAll('.ubes .ub')],
      lat: el.querySelector('.lat'),
      latCount: el.querySelectorAll('.lat-row').length,
      foot: el.querySelector('.cfoot .up-time b'),
      sp: el.querySelector('.cfoot .sp'),
    };
  }

  function paintDots(box, pct, level) {
    if (!box) return;
    const on = Math.round(clampPct(pct) / 100 * box.children.length);
    for (let i = 0; i < box.children.length; i++) box.children[i].classList.toggle('on', i < on);
    box.classList.toggle('warn', level === 'warn');
    box.classList.toggle('bad', level === 'bad');
  }

  const levelOf = (p) => (p > 90 ? 'bad' : p > 75 ? 'warn' : '');

  function renderDash() {
    const list = state.nodes;

    /* 节点数量、顺序、名字都没变，且卡片还挂在文档上 → 原地更新，不重建 DOM
       （从详情页返回时旧卡片已被 innerHTML 冲掉，isConnected 会变 false，走重建） */
    const alive = DASH.cards.size === list.length && list.every((n) => {
      const r = DASH.cards.get(n.id);
      return r && r.el.isConnected;
    });
    if (list.length && DASH.key === dashKey(list) && alive) { updateDash(); return; }

    const online = list.filter((n) => n.online).length;
    const rx = list.reduce((s, n) => s + (n.netRxKbps || 0), 0);
    const tx = list.reduce((s, n) => s + (n.netTxKbps || 0), 0);
    const trafficTotal = list.reduce((s, n) => s + (n.monthRxGb || 0) + (n.monthTxGb || 0), 0);

    const cards = list.map(cardHTMLOf).join('');

    const empty = `<div class="empty-state">
      <h3>还没有节点</h3>
      <p>去 <a href="/admin.html">后台</a> 新建一个节点，页面会给出该节点专属的一键安装命令，在 VPS 上以 root 执行即可。</p>
      <p><code>curl -fsSL http://本机地址/install.sh | bash -s -- --token &lt;TOKEN&gt; --server http://本机地址</code></p>
    </div>`;

    $('#app').innerHTML = `
      ${trustBarHTML()}
      <section class="strip">
        <div class="kpi"><span>节点总数</span><strong id="kpi-total">0<small>台</small></strong></div>
        <div class="kpi"><span>在线 / 全部</span><strong id="kpi-online">0<small>/ 0</small></strong></div>
        <div class="kpi"><span>实时下行合计</span><strong id="kpi-rx">—</strong></div>
        <div class="kpi"><span>实时上行合计</span><strong id="kpi-tx">—</strong></div>
        <div class="kpi"><span>近 30 天流量</span><strong id="kpi-traffic">—</strong></div>
      </section>
      ${list.length ? `<section class="grid">${cards}</section>` : empty}`;

    DASH.key = dashKey(list);
    DASH.cards = new Map([...$('#app').querySelectorAll('.card')].map((el) => [Number(el.dataset.id), cardRefs(el)]));
    DASH.kpi = {
      total: $('#kpi-total'), online: $('#kpi-online'),
      rx: $('#kpi-rx'), tx: $('#kpi-tx'), traffic: $('#kpi-traffic'),
    };
    updateDash();
  }

  function updateDash() {
    const list = state.nodes;
    const online = list.filter((n) => n.online).length;
    const rx = list.reduce((s, n) => s + (n.netRxKbps || 0), 0);
    const tx = list.reduce((s, n) => s + (n.netTxKbps || 0), 0);
    const trafficTotal = list.reduce((s, n) => s + (n.monthRxGb || 0) + (n.monthTxGb || 0), 0);

    if (DASH.kpi) {
      DASH.kpi.total.innerHTML = `${list.length}<small>台</small>`;
      DASH.kpi.online.innerHTML = `${online}<small>/ ${list.length}</small>`;
      DASH.kpi.rx.textContent = fmtSpeed(rx);
      DASH.kpi.tx.textContent = fmtSpeed(tx);
      DASH.kpi.traffic.textContent = fmtGb(trafficTotal);
    }

    for (const n of list) {
      const r = DASH.cards.get(n.id);
      if (!r) continue;
      r.el.classList.toggle('off', !n.online);
      if (r.status) {
        r.status.className = 'st ' + (n.online ? 'on' : 'off');
        r.status.textContent = n.online ? '在线' : '离线';
      }
      /* 延迟目标数量变化（后台增删）时整卡重建，其余情况原地更新 */
      if (r.latCount !== (n.latency || []).length) {
        r.el.insertAdjacentHTML('afterend', cardHTMLOf(n));
        const fresh = r.el.nextElementSibling;
        r.el.remove();
        DASH.cards.set(n.id, cardRefs(fresh));
        continue;
      }
      const setCell = (i, pct, value, sub) => {
        const c = r.cells[i];
        if (!c) return;
        if (c.v) c.v.textContent = value;
        if (c.s) c.s.textContent = sub;
        paintDots(c.dots, pct, levelOf(pct));
      };
      const loadP = n.cores ? (Number(n.load1) / n.cores) * 100 : 0;
      setCell(0, n.memP, pctText(n.memP), `${n.memUsedMb} MB / ${n.memTotalMb} MB`);
      setCell(1, n.cpuP, pctText(n.cpuP), `${n.cores || 0} 核`);
      setCell(2, n.diskP, pctText(n.diskP), `${gb2(n.diskUsedGb)} / ${gb2(n.diskTotalGb)} GB`);
      setCell(3, loadP, num2(n.load1), `${num2(n.load1)} / ${num2(n.load5)} / ${num2(n.load15)}`);
      if (r.up) r.up.textContent = n.online ? fmtSpeed(n.netTxKbps) : '—';
      if (r.down) r.down.textContent = n.online ? fmtSpeed(n.netRxKbps) : '—';
      if (r.out) r.out.textContent = fmtGb(n.monthTxGb);
      if (r.inflow) r.inflow.textContent = fmtGb(n.monthRxGb);
      if (r.upPct) r.upPct.textContent = n.uptime && n.uptime.pct != null ? Number(n.uptime.pct).toFixed(1) + '%' : '—';
      if (r.ubars && n.uptime && Array.isArray(n.uptime.bars)) {
        r.ubars.forEach((bar, i) => {
          const v = i < n.uptime.bars.length ? n.uptime.bars[i] : null;
          bar.className = 'ub ' + upClassOf(v);
          bar.title = upTitleOf(n, i);
        });
      }
      if (r.foot) r.foot.textContent = n.online ? fmtUptime(n.uptimeS) : '—';
      if (r.sp) r.sp.textContent = n.online ? '刚刚上报' : '最后在线 ' + timeAgo(n.lastSeen);
      const rows = r.lat ? r.lat.querySelectorAll('.lat-row') : [];
      (n.latency || []).forEach((p, i) => {
        const row = rows[i];
        if (!row) return;
        const lv = row.querySelector('.lv');
        if (lv) {
          lv.textContent = latText(n, p);
          lv.className = 'lv ' + latClass(n, p);
        }
        paintDots(row.querySelector('.dots'), latPct(p), latDotLevel(n, p));
        const lp = row.querySelector('.lp');
        if (lp) lp.textContent = n.online ? (Number(p.loss) || 0).toFixed(1) + '%' : '—';
      });
    }

    updateTopbar();
  }

  /* ================= 详情 ================= */
  const CARDS = {
    cpu: { title: 'CPU 利用率', fmt: 'pct', render: (s) => [{ name: 'CPU 利用率', color: C.sky, area: true, data: s.cpu }] },
    load: { title: '系统负载', fmt: 'num', render: (s) => [{ name: '1 分钟负载', color: C.ok, data: s.load }] },
    spd: {
      title: '平均网速', fmt: 'kbs', unit: '瞬时速率',
      render: (s) => [
        { name: '下行网速', color: C.ok, area: true, data: s.rxKbps },
        { name: '上行网速', color: C.sky, data: s.txKbps },
      ],
    },
    traffic: {
      title: '流量统计', fmt: 'gb', unit: '本区间累计',
      render: (s) => [
        { name: '下行流量', color: C.ok, area: true, data: s.rxCumGb },
        { name: '上行流量', color: C.sky, data: s.txCumGb },
        { name: '总流量', color: C.warn, dash: true, data: s.rxCumGb.map((v, i) => +(v + s.txCumGb[i]).toFixed(3)) },
      ],
    },
    mem: {
      title: '内存占用', fmt: 'mb',
      render: (s) => [{ name: '内存', color: C.sky, area: true, data: s.mem }, { name: 'Swap', color: C.ok, area: true, data: s.swap }],
    },
    disk: { title: '硬盘用量', fmt: 'gb', render: (s) => [{ name: '硬盘用量', color: C.sky, area: true, data: s.disk }] },
  };

  const cardDef = (id) => (CARDS[id] ? CARDS[id] : null);

  const FMT = {
    pct: (v) => v.toFixed(1) + '%',
    ms: (v) => Math.round(v) + 'ms',
    mb: (v) => (v >= 1024 ? (v / 1024).toFixed(1) + 'GB' : Math.round(v) + 'MB'),
    gb: (v) => (v >= 1 ? v.toFixed(2) + 'GB' : Math.round(v * 1024) + 'MB'),
    kbs: (v) => (v >= 1024 ? (v / 1024).toFixed(1) + 'MB/s' : Math.round(v) + 'KB/s'),
    num: (v) => v.toFixed(2),
    msTip: (v) => Math.round(v) + ' ms',
  };

  function fmtLabels(labels, range) {
    return labels.map((t) => {
      const d = new Date(t * 1000);
      if (range === '1h' || range === '1d') return pad(d.getHours()) + ':' + pad(d.getMinutes());
      if (range === '1M') return (d.getMonth() + 1) + '/' + d.getDate();
      return (d.getMonth() + 1) + '月';
    });
  }

  function cardHTML(id) {
    const c = cardDef(id);
    if (!c) return '';
    const rk = state.ranges[id] || '1d';
    return `<section class="panel">
      <div class="phead"><h4>${c.title}</h4>${c.unit ? `<span class="unit">${c.unit}</span>` : ''}
        <div class="rtabs">${RANGE_KEYS.map((k) => `<button class="rtab${k === rk ? ' on' : ''}" data-card="${id}" data-range="${k}">${RANGE_LABEL[k]}</button>`).join('')}</div>
      </div>
      <div class="cv" id="cv-${id}"><div class="empty">加载中…</div></div>
    </section>`;
  }

  function baseOption(labelsArr, fmtY, fmtVal) {
    const fv = fmtVal || ((v) => v);
    return {
      grid: { left: 60, right: 20, top: 46, bottom: 30 },
      tooltip: {
        trigger: 'axis', confine: true, textStyle: { fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: '#c7ced6' } },
        formatter: (ps) => {
          const list = (Array.isArray(ps) ? ps : [ps]).filter(Boolean);
          if (!list.length) return '';
          const head = `<div style="font-size:11px;color:#79838f;margin-bottom:4px">${list[0].axisValueLabel || list[0].name || ''}</div>`;
          const rows = list.map((p) => {
            const v = p.value == null || p.value === '-' ? '—' : fv(p.value);
            return `<div style="display:flex;align-items:center;gap:6px;line-height:19px">${p.marker}`
              + `<span style="flex:1;margin-right:16px">${p.seriesName}</span>`
              + `<b style="font-weight:600">${v}</b></div>`;
          }).join('');
          return head + rows;
        },
      },
      legend: { top: 6, left: 'center', icon: 'circle', itemWidth: 8, itemHeight: 8, itemGap: 18, textStyle: { fontSize: 11, color: '#79838f' } },
      xAxis: { type: 'category', data: labelsArr, boundaryGap: false, axisLine: { lineStyle: { color: '#e6e9ed' } }, axisTick: { show: false }, axisLabel: { fontSize: 10, color: '#9aa3ad', hideOverlap: true, margin: 10 } },
      yAxis: { type: 'value', splitLine: { lineStyle: { color: '#f1f3f5' } }, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { fontSize: 10, color: '#9aa3ad', formatter: fmtY } },
      animationDuration: 500,
    };
  }

  function lineSeries(name, data, color, area, dash) {
    return {
      name, type: 'line', smooth: 0.6, symbol: 'none', showSymbol: false, connectNulls: true,
      lineStyle: { width: 2, color, type: dash ? 'dashed' : 'solid' }, itemStyle: { color },
      areaStyle: area
        ? { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: color + '45' }, { offset: 1, color: color + '05' }]) }
        : null,
      emphasis: { focus: 'series' }, data,
    };
  }

  /* 图表库没加载时给一句人话，而不是 "echarts is not defined" */
  function chartErr(err) {
    if (typeof echarts === 'undefined' || /echarts is not defined/.test(String(err && err.message))) {
      return '图表库没加载出来：面板自带 /vendor/echarts.min.js，若文件缺失会自动尝试 cdn.jsdelivr.net。';
    }
    return esc(err && err.message ? err.message : '图表渲染失败');
  }

  /* 图表库按需加载：先试面板自带的 /vendor/echarts.min.js，失败再回退 CDN。
     renderTab() 会 await 它，所以「加载中…」不会卡住，画图时 echarts 一定可用。 */
  const ECHARTS_SOURCES = [
    '/vendor/echarts.min.js',
    'https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js',
  ];
  let echartsPromise = null;
  function ensureEcharts() {
    if (typeof echarts !== 'undefined' && echarts && typeof echarts.init === 'function') return Promise.resolve(true);
    if (echartsPromise) return echartsPromise;
    echartsPromise = new Promise((resolve) => {
      const load = (i) => {
        if (typeof echarts !== 'undefined' && echarts && typeof echarts.init === 'function') return resolve(true);
        if (i >= ECHARTS_SOURCES.length) return resolve(false);
        const s = document.createElement('script');
        s.src = ECHARTS_SOURCES[i];
        s.async = true;
        s.onload = () => load(i + 1);
        s.onerror = () => load(i + 1);
        document.head.appendChild(s);
      };
      load(0);
    });
    return echartsPromise;
  }

  async function paintCard(id) {
    const el = document.getElementById('cv-' + id);
    if (!el) return;
    const card = cardDef(id);
    const n = state.node;
    const rk = state.ranges[id] || '1d';
    if (!card || !n) return;
    try {
      const s = await getSeries(n.id, rk);
      if (!s.labels.length) { el.innerHTML = '<div class="empty">暂无数据（等待上报）</div>'; return; }
      const labels = s.labels;
      const series = card.render(s);
      const opt = baseOption(fmtLabels(labels, rk), FMT[card.fmt], FMT[card.fmt]);
      opt.series = series.map((x) => lineSeries(x.name, smooth(x.data), x.color, x.area, x.dash));
      if (state.charts[id]) state.charts[id].dispose();
      const ch = echarts.init(el);
      ch.setOption(opt);
      state.charts[id] = ch;
    } catch (err) {
      el.innerHTML = `<div class="empty">${chartErr(err)}</div>`;
    }
  }

  function clearCharts() {
    Object.values(state.charts).forEach((c) => { try { c.dispose(); } catch (e) { /* ignore */ } });
    state.charts = {};
  }

  const infoRow = (k, v) => `<div class="row"><span>${k}</span><b title="${esc(v)}">${esc(v)}</b></div>`;

  async function renderDetail() {
    const n = state.node;
    $('#app').innerHTML = `
      <div class="dhead">
        <span class="back" data-back>← 返回</span>
        <span class="sep">|</span>
        <h2>${esc(n.name)}</h2>
        <span class="sub">${esc(n.os || '未知系统')}${n.kernel ? ' · ' + esc(n.kernel) : ''}</span>
        <div class="chips">
          ${n.online ? '<span class="st on">在线</span>' : '<span class="st off">离线</span>'}
          ${n.virt ? `<span class="chip">${esc(n.virt)}</span>` : ''}
          <span class="chip">${n.cores} 核 / ${n.memTotalMb} MB</span>
          ${n.ip4 ? `<span class="chip">${esc(n.ip4)}</span>` : ''}
          <a class="chip trust-chip loading" id="detailTrustChip" href="#/trust" title="查看数据可信度诊断">数据可信度：…</a>
        </div>
      </div>
      <div class="tabs">${TABS.map((t) => `<button class="tab${t.k === state.tab ? ' on' : ''}" data-tab="${t.k}">${t.t}</button>`).join('')}</div>
      <div id="tab-body"></div>`;
    await renderTab();
    applyTrustUI();
  }

  /* ================= 网络延迟（所有目标统一管理） ================= */
  const PROBE_TYPE = { icmp: 'ICMP', tcp: 'TCP' };
  const probeTarget = (p) => (p.type === 'tcp' ? `${p.host}:${p.port}` : p.host);

  function probeBadge(p) {
    if (p.enabled === false) return '<span class="pv off">已停用</span>';
    if (!state.node || !state.node.online) return '<span class="pv off">—</span>';
    if (p.latest === undefined || p.latestTs === 0) return '<span class="pv wait">待测</span>';
    if (p.latest == null) return '<span class="pv bad">超时</span>';
    const cls = p.latest < 50 ? 'ok' : p.latest < 150 ? 'mid' : 'bad';
    return `<span class="pv ${cls}">${Math.round(p.latest)} ms</span>`;
  }

  function probeCard(p) {
    const s = p.stats;
    const ms = (v) => (v == null ? '—' : `${Number(v).toFixed(1)} <small>ms</small>`);
    const loss = s && s.loss != null ? s.loss : null;
    const lossCls = loss == null || loss === 0 ? '' : loss >= 5 ? ' bad' : ' warn';
    const title = s
      ? `区间统计：${s.samples} 次探测，成功 ${s.success} 次；P95/P99 为最近秩，抖动为相邻成功样本延迟差的均值`
      : '所选时间范围内暂无探测样本';
    return `<section class="panel pcard${p.enabled === false ? ' off' : ''}">
      <div class="phead">
        <h4>${esc(p.name)}</h4>
        <span class="ptype">${PROBE_TYPE[p.type] || p.type} · ${esc(probeTarget(p))}</span>
        ${probeBadge(p)}
      </div>
      <div class="pstats" title="${esc(title)}">
        <div class="pstat"><span>平均延迟</span><b>${s ? ms(s.avg) : '—'}</b></div>
        <div class="pstat"><span>P95</span><b>${s ? ms(s.p95) : '—'}</b></div>
        <div class="pstat"><span>P99</span><b>${s ? ms(s.p99) : '—'}</b></div>
        <div class="pstat"><span>抖动</span><b>${s ? ms(s.jitter) : '—'}</b></div>
        <div class="pstat"><span>丢包率</span><b class="${lossCls}">${loss != null ? `${Number(loss).toFixed(1)} <small>%</small>` : '—'}</b></div>
      </div>
      <div class="cv" id="pcv-${p.id}"><div class="empty">加载中…</div></div>
    </section>`;
  }

  function paintProbe(p, labels, rk) {
    const el = document.getElementById('pcv-' + p.id);
    if (!el) return;
    if (!labels.length) { el.innerHTML = '<div class="empty">暂无数据（等待上报）</div>'; return; }
    const opt = baseOption(fmtLabels(labels, rk), FMT.ms, FMT.msTip);
    opt.legend = { show: true, top: 6, left: 'center', icon: 'circle', itemWidth: 8, itemHeight: 8, itemGap: 18, textStyle: { fontSize: 11, color: '#79838f' } };
    opt.series = [
      { name: '最低延迟', data: p.min, color: C.sky },
      { name: '平均延迟', data: p.avg, color: C.ok },
      { name: '最高延迟', data: p.max, color: C.warn },
    ].map((x) => {
      const s = lineSeries(x.name, smooth(x.data), x.color, false, false);
      s.connectNulls = false; // 超时的点留空，能看出断线
      return s;
    });
    if (state.charts['probe-' + p.id]) state.charts['probe-' + p.id].dispose();
    const ch = echarts.init(el);
    ch.setOption(opt);
    state.charts['probe-' + p.id] = ch;
  }

  /* 网络延迟页：一条总览（所有目标的平均延迟）+ 每个目标一张卡 */
  async function renderLatency(body, n) {
    const rk = state.ranges.lat || '1d';
    let data = { items: [], labels: [] };
    try { data = await api(`/api/node/${n.id}/probes?range=${rk}`); } catch (e) { /* 旧版服务端没有该接口 */ }
    const items = data.items || [];
    if (!items.length) {
      body.innerHTML = `<div class="empty-state">
        <h3>还没有延迟目标</h3>
        <p>去 <a href="/admin.html">后台 → 网络延迟</a> 添加监控目标，支持 ICMP（ping）和 TCP（端口连通），所有节点都会对它探测。</p>
        <p><code>例如：1.1.1.1 / ICMP，或 api.example.com:443 / TCP</code></p>
      </div>`;
      return;
    }
    const onCount = items.filter((p) => p.enabled !== false).length;
    const head = `<div class="lat-head">
      <h4>网络延迟</h4>
      <span class="phint">${onCount} 个目标在运行${items.length > onCount ? `（${items.length - onCount} 个已停用）` : ''} · 每轮上报探测一次 · 指标为所选时间范围统计${n.online ? '' : ' · 节点当前离线'}</span>
      <div class="rtabs">${RANGE_KEYS.map((k) => `<button class="rtab${k === rk ? ' on' : ''}" data-latrange="${k}">${RANGE_LABEL[k]}</button>`).join('')}</div>
    </div>`;
    body.innerHTML = head
      + `<section class="panel"><div class="phead"><h4>各目标平均延迟</h4></div><div class="cv" id="pcv-all"><div class="empty">加载中…</div></div></section>`
      + items.map(probeCard).join('');
    paintProbeAll(items, data.labels, rk);
    items.forEach((p) => paintProbe(p, data.labels, rk));
  }

  function paintProbeAll(items, labels, rk) {
    const el = document.getElementById('pcv-all');
    if (!el) return;
    const lines = items.filter((p) => p.enabled !== false);
    if (!labels.length) { el.innerHTML = '<div class="empty">暂无数据（等待上报）</div>'; return; }
    const opt = baseOption(fmtLabels(labels, rk), FMT.ms, FMT.msTip);
    opt.series = lines.map((p, i) => lineSeries(p.name, smooth(p.avg), NET_COLORS[i % NET_COLORS.length], false, false));
    if (state.charts['probe-all']) state.charts['probe-all'].dispose();
    const ch = echarts.init(el);
    ch.setOption(opt);
    state.charts['probe-all'] = ch;
  }

  async function renderTab() {
    clearCharts();
    const chartOK = await ensureEcharts();
    const body = $('#tab-body');
    if (!body) return;
    const n = state.node;
    if (!chartOK) {
      body.innerHTML = `<div class="empty-state"><h3>图表库没能加载</h3><p>面板自带的 <code>/vendor/echarts.min.js</code> 打不开，备用 CDN 也没连上。可以手动下载 <code>echarts.min.js</code> 放到 <code>server/public/vendor/</code> 下再刷新。</p></div>`;
      return;
    }

    if (state.tab === 'overview') {
      const memUsed = n.memUsedMb;
      body.innerHTML = `
        <div class="info">
          ${state.me && state.me.authenticated
            ? `${infoRow('IPv4 地址', n.ip4 || '—')}${infoRow('IPv6 地址', n.ip6 || '—')}`
            : infoRow('IPv4 / IPv6 地址', '登录后可见')}
          ${infoRow('CPU 类型', n.cpuModel || '—')}${infoRow('CPU 核心', (n.cores || 0) + ' 核')}
          ${infoRow('操作系统', n.os || '—')}${infoRow('内核版本', n.kernel || '—')}
          ${infoRow('虚拟化', n.virt || '—')}${infoRow('运行时长', fmtUptime(n.uptimeS))}
          ${infoRow('内存总量', n.memTotalMb + ' MB')}${infoRow('硬盘总量', n.diskTotalGb + ' GB')}
          ${infoRow('实时网速', '↑ ' + fmtSpeed(n.netTxKbps) + '　↓ ' + fmtSpeed(n.netRxKbps))}${infoRow('最后上报', n.online ? '刚刚' : timeAgo(n.lastSeen))}
          ${infoRow('Agent 版本', n.agentVersion ? `v${n.agentVersion}${n.agentOutdated ? ' → v' + (n.agentLatest || '新') : ''}${n.updatePending ? '（等待自动更新）' : ''}` : '未上报（旧版，可重新运行安装命令升级）')}${infoRow('节点编号', '#' + n.id)}
        </div>
        <div class="stats3">
          <div class="scard">
            <div class="lb">当前平均负载</div>
            <div class="vv">${(n.load1 || 0).toFixed(2)}<small>1 分钟</small></div>
            <div class="hint">${(n.load1 || 0).toFixed(2)}　${(n.load5 || 0).toFixed(2)}　${(n.load15 || 0).toFixed(2)}</div>
            <div class="track"><i style="width:${Math.min(100, n.cpuP || 0)}%"></i></div>
          </div>
          <div class="scard">
            <div class="lb">当前内存使用</div>
            <div class="vv">${memUsed} MB<small>/ ${n.memTotalMb} MB</small></div>
            <div class="hint">${(n.memP || 0).toFixed(0)}% · Swap ${n.swapUsedMb} MB</div>
            <div class="track"><i style="width:${Math.min(100, n.memP || 0)}%"></i></div>
          </div>
          <div class="scard">
            <div class="lb">当前硬盘使用</div>
            <div class="vv">${(n.diskUsedGb || 0).toFixed(2)}<small>GB / ${n.diskTotalGb} GB</small></div>
            <div class="hint">${(n.diskP || 0).toFixed(0)}% · 剩余 ${Math.max(0, n.diskTotalGb - (n.diskUsedGb || 0)).toFixed(1)} GB</div>
            <div class="track"><i class="${n.diskP > 90 ? 'bad' : n.diskP > 75 ? 'warn' : ''}" style="width:${Math.min(100, n.diskP || 0)}%"></i></div>
          </div>
        </div>
        ${cardHTML('cpu')}`;
      paintCard('cpu');
    } else if (state.tab === 'latency') {
      await renderLatency(body, n);
    } else if (state.tab === 'load') {
      body.innerHTML = cardHTML('spd') + cardHTML('traffic');
      ['spd', 'traffic'].forEach(paintCard);
    } else if (state.tab === 'mem') {
      body.innerHTML = cardHTML('mem');
      paintCard('mem');
    } else if (state.tab === 'disk') {
      body.innerHTML = cardHTML('disk');
      paintCard('disk');
    }
  }

  /* ================= 数据可信度（公开诊断页） ================= */
  function trustIssuesHTML(list) {
    if (!list || !list.length) return '<div class="t-okline">✓ 未发现数据异常</div>';
    return `<ul class="t-issues">${list.map((i) => `<li class="t-issue ${esc(i.level)}"><i></i><span>${esc(i.text)}</span></li>`).join('')}</ul>`;
  }

  function trustGapsHTML(n) {
    const c = n.coverage24h || {};
    const gaps = c.gaps || [];
    if (!c.nodeGapCount) return '<div class="t-gaps-none">近 24 小时没有节点自身缺口</div>';
    if (!gaps.length) return '';
    return `<details class="t-gaps" data-gap-node="${esc(n.id)}">
      <summary>近 24 小时节点自身缺口 ${c.nodeGapCount} 段 · 共 ${fmtDur(c.missingSec)}</summary>
      <ul>${gaps.map((g) => `<li><span>${fmtShortTime(g.from)} – ${fmtShortTime(g.to)}</span><em>${fmtDur(g.durationSec)}</em></li>`).join('')}</ul>
      ${c.gapsTruncated ? '<div class="t-small">仅显示最近的部分缺口</div>' : ''}
    </details>`;
  }

  function trustNodeHTML(n) {
    const c24 = n.coverage24h || {};
    const c30 = n.coverage30d || {};
    const tr = n.traffic || {};
    const pct24 = c24.pct == null ? '—' : Number(c24.pct).toFixed(1) + '%';
    const pct30 = c30.pct == null ? '—' : Number(c30.pct).toFixed(1) + '%';
    const p30cls = c30.pct != null && c30.pct < 99.5 && !c30.retentionLimited ? 'warn' : '';
    const p24cls = c24.nodeGapCount ? (c24.pct != null && c24.pct < 50 ? 'bad' : 'warn') : '';
    const ph = Number(c30.presentHours) || 0;
    const expD = Number(c30.expectedDays) || 0;
    const cov30text = expD < 1
      ? `${ph} / ${Math.round(Number(c30.expectedHours) || 0)} 小时`
      : `约 ${(ph / 24).toFixed(1)} / ${expD.toFixed(1)} 天`;
    const retNote = c30.retentionLimited ? ` · 原始样本仅保留 ${c30.retentionDays || '?'} 天` : '';
    const gapNote = c24.nodeGapCount
      ? `节点自身缺口 ${c24.nodeGapCount} 段 · 共 ${fmtDur(c24.missingSec)}`
      : '节点上报连续，无自身缺口';
    return `<section class="panel tnode level-${esc(n.level)}" data-trust-node-id="${esc(n.id)}">
      <div class="tn-head">
        <div class="tn-tt">
          <h4>${esc(n.name)}</h4>
          ${n.online ? '<span class="st on">在线</span>' : '<span class="st off">离线</span>'}
          <span class="tlevel ${esc(n.level)}">${esc(n.label)}</span>
        </div>
        <div class="tn-sum">${esc(n.summary)}</div>
      </div>
      <div class="tn-grid">
        <div class="tn-cell">
          <span>近 24 小时观测覆盖率</span>
          <strong class="${p24cls}">${pct24}</strong>
          <small>${esc(gapNote)}</small>
        </div>
        <div class="tn-cell">
          <span>近 30 天原始样本覆盖</span>
          <strong class="${p30cls}">${pct30}</strong>
          <small>${esc(cov30text + retNote)}${c30.firstTs ? `<br>最早样本 ${fmtShortTime(c30.firstTs)}` : ''}</small>
        </div>
        <div class="tn-cell">
          <span>近 24 小时流量统计</span>
          <strong class="tstatus ${esc(tr.level || '')}">${esc(tr.status || '—')}</strong>
          <small>入站 ${fmtSize(tr.rx24hBytes)} · 出站 ${fmtSize(tr.tx24hBytes)}</small>
        </div>
      </div>
      <div class="tn-note">${esc(tr.note || '')}</div>
      ${trustIssuesHTML(n.issues || [])}
      ${trustGapsHTML(n)}
    </section>`;
  }

  function renderTrustBody(data) {
    const body = $('#trustBody');
    if (!body || !data) return;
    /* 30 秒自动刷新时保留访客已展开的节点缺口明细 */
    const opened = new Set([...body.querySelectorAll('details.t-gaps[open]')]
      .map((d) => d.closest('[data-trust-node-id]')?.dataset.trustNodeId).filter(Boolean));
    const o = data.overall || {};
    const counts = o.counts || {};
    const g = o.globalGaps || [];
    const shown = g.slice(-6);
    const globalHTML = g.length ? `<div class="t-global">
      <div class="t-global-h"><span class="tlevel warn">全局观测缺口</span>
        <span>近 24 小时共 ${o.globalGapCount || g.length} 段、${fmtDur(o.globalGapSec)}，期间所有节点均无上报（面板未采集或整体网络中断）。这些时段不计入各节点的覆盖率。</span>
      </div>
      <ul>${shown.map((x) => `<li><span>${fmtShortTime(x.from)} – ${fmtShortTime(x.to)}</span><em>${fmtDur(x.durationSec)}</em></li>`).join('')}</ul>
      ${g.length > shown.length ? `<div class="t-small">仅显示最近 ${shown.length} 段</div>` : ''}
    </div>` : '';
    const ico = o.level === 'ok' ? '✓' : o.level === 'bad' ? '!' : '△';
    const nodes = data.nodes || [];
    body.innerHTML = `
      <section class="panel thero level-${esc(o.level || 'warn')}">
        <div class="thero-main">
          <span class="thero-ico">${ico}</span>
          <div><h3>${esc(TRUST_LABEL[o.level] || o.label || '数据可信度')}</h3><p>${esc(o.summary || '')}</p></div>
        </div>
        <div class="thero-meta">
          <span>节点 ${counts.total || 0} 台 · 在线 ${counts.online || 0}</span>
          <span>可信 ${counts.ok || 0} · 有提示 ${counts.warn || 0} · 异常 ${counts.bad || 0}</span>
          <span>诊断时间 ${fmtDateTime(data.generatedAt)} · v${esc(data.version || '')}</span>
        </div>
      </section>
      ${globalHTML}
      <div class="t-legend">
        <span><i class="t-dot ok"></i>可信：上报连续、流量记录正常</span>
        <span><i class="t-dot warn"></i>基本可信：有数据缺口或待补记提示</span>
        <span><i class="t-dot bad"></i>数据异常：流量计数存在异常</span>
      </div>
      ${nodes.length ? nodes.map(trustNodeHTML).join('') : `<div class="empty-state"><h3>暂无节点</h3><p>后台添加节点并安装 Agent 后，这里会显示每个节点的数据可信度。</p></div>`}
      <div class="t-footnote">
        口径说明：近 24 小时覆盖按可观测时间计算，节点自身缺口来自上报中断；全局缺口是所有节点都没有数据的时段，不计入单节点覆盖率。近 30 天覆盖统计原始样本有数据的小时占比，更早的历史流量另存于日聚合中。流量异常保护事件从 v1.2.0 开始记录；旧版 Agent 与运维明细请在后台查看。
      </div>`;
    for (const id of opened) {
      const nodeEl = [...body.querySelectorAll('[data-trust-node-id]')].find((el) => el.dataset.trustNodeId === id);
      const detail = nodeEl && nodeEl.querySelector('details.t-gaps');
      if (detail) detail.open = true;
    }
  }

  async function renderTrustPage() {
    state.node = null;
    state.view = 'trust';
    clearCharts();
    const app = $('#app');
    if (!app) return;
    app.innerHTML = `
      <div class="dhead">
        <a class="back" href="#/">← 返回</a>
        <span class="sep">|</span>
        <h2>数据可信度</h2>
        <span class="sub">这些统计数字是否可信 · 数据覆盖与流量台账诊断</span>
        <div class="chips">
          <button class="btn ghost sm" id="trustRefresh" style="height:30px">刷新诊断</button>
          ${state.me && state.me.authenticated ? '<a class="chip" href="/admin.html#trust">后台明细 →</a>' : ''}
        </div>
      </div>
      <div id="trustBody">${state.trust ? '' : '<div class="panel tnode"><div class="empty">正在检查数据完整性…</div></div>'}</div>`;
    if (state.trust) renderTrustBody(state.trust);
    try {
      const data = await fetchTrust();
      renderTrustBody(data);
    } catch (err) {
      const body = $('#trustBody');
      if (body) body.innerHTML = `<div class="empty-state"><h3>数据可信度暂时无法加载</h3><p>${esc(err.message || '请稍后点击刷新诊断重试')}</p></div>`;
    }
  }

  /* ================= 路由 ================= */
  async function route() {
    const hash = location.hash || '#/';
    if (hash === '#/trust') {
      state.node = null;
      document.title = '数据可信度 · NodeLens';
      await renderTrustPage();
    } else if (hash.startsWith('#/node/')) {
      const [idRaw, tabRaw] = hash.slice(7).split('/');
      const id = Number(idRaw);
      const tab = TABS.some((t) => t.k === tabRaw) ? tabRaw : 'overview';
      const node = state.nodes.find((n) => n.id === id);
      if (!node) { location.hash = '#/'; return; }
      const changedNode = !state.node || state.node.id !== node.id;
      state.node = node;
      state.tab = tab;
      state.view = 'node';
      if (changedNode) { state.ranges = {}; clearCharts(); }
      await renderDetail();
      document.title = node.name + ' · NodeLens';
    } else {
      state.node = null;
      state.view = 'dash';
      clearCharts();
      document.title = '仪表盘 · NodeLens';
      renderDash();
    }
    window.scrollTo(0, 0);
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('#trustRefresh')) { renderTrustPage().catch((err) => console.error(err)); return; }
    const card = e.target.closest('.card[data-id]');
    if (card) { location.hash = '#/node/' + card.dataset.id; return; }
    if (e.target.closest('[data-back]')) { location.hash = '#/'; return; }
    const tab = e.target.closest('[data-tab]');
    if (tab && state.node) { location.hash = `#/node/${state.node.id}/${tab.dataset.tab}`; return; }
    const rt = e.target.closest('.rtab');
    if (rt) {
      if (rt.dataset.latrange) {
        state.ranges.lat = rt.dataset.latrange;
        renderTab().catch((err) => console.error(err));
        return;
      }
      const id = rt.dataset.card;
      state.ranges[id] = rt.dataset.range;
      rt.parentNode.querySelectorAll('.rtab').forEach((b) => b.classList.toggle('on', b === rt));
      paintCard(id);
    }
  });

  window.addEventListener('hashchange', () => { route().catch((e) => console.error(e)); });
  window.addEventListener('resize', () => {
    Object.values(state.charts).forEach((c) => { try { c.resize(); } catch (e) { /* ignore */ } });
  });

  /* ================= 外观：壁纸与毛玻璃 ================= */
  function applyAppearance(cfg) {
    const root = document.documentElement;
    const wall = (cfg && cfg.wallpaperUrl) || '';
    document.body.classList.toggle('has-wall', !!wall);
    if (wall) root.style.setProperty('--wall', `url("${wall.replace(/"/g, '%22')}")`);
    else root.style.removeProperty('--wall');

    const on = !!(cfg && cfg.glass);
    document.body.classList.toggle('glass', on);
    if (on) {
      const alpha = Math.min(100, Math.max(10, Number(cfg.glassOpacity) || 55)) / 100;
      root.style.setProperty('--card', `rgba(255,255,255,${alpha.toFixed(2)})`);
      root.style.setProperty('--glass-alpha', alpha.toFixed(2));
    } else {
      root.style.removeProperty('--card');
      root.style.removeProperty('--glass-alpha');
    }
  }

  /* ================= 启动 ================= */
  (async function boot() {
    let me = { authenticated: false };
    try { me = await api('/api/me'); } catch { /* 忽略 */ }
    state.me = me;
    let cfg = {};
    try { cfg = await api('/api/config'); } catch { /* 忽略 */ }
    applyAppearance(cfg);
    renderUserbox(me);
    try {
      const health = await api('/api/health');
      const ver = $('#app-version');
      if (ver && health.version) ver.textContent = ' · v' + health.version;
    } catch { /* 忽略 */ }

    if (!me.authenticated && me.publicAccess === false) {
      $('#app').innerHTML = `<div class="empty"><h4>需要登录才能查看</h4>
        <p>管理员关闭了公开访问。<a href="/login.html?next=/">点此登录</a></p></div>`;
      return;
    }

    await loadNodes();
    updateTopbar();
    fetchTrust().catch(() => {});
    await route();

    /* 仪表盘 5s 刷新（agent 默认 15s 上报一次），详情页每 60s 刷新，避免图表频繁重绘 */
    let tickCount = 0;
    setInterval(async () => {
      tickCount++;
      try {
        if (state.view === 'trust') return;
        if (state.node && tickCount % 12 !== 0) return;
        clearCache();
        await loadNodes();
        updateTopbar();
        if (!state.node) { renderDash(); return; }
        const fresh = state.nodes.find((n) => n.id === state.node.id);
        if (!fresh) { location.hash = '#/'; return; }
        state.node = fresh;
        await renderDetail();
      } catch (e) { /* 忽略瞬时错误 */ }
    }, 5000);
    /* 可信度诊断较重（服务端短缓存），30s 更新一次摘要徽标 */
    setInterval(async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const data = await fetchTrust();
        /* 正在看诊断页时同步刷新正文（保留已展开的缺口明细与滚动位置），其他页面只更新徽标 */
        if (data && state.view === 'trust') renderTrustBody(data);
      } catch { /* 下一轮自动重试，页面上保留上一次结果 */ }
    }, 30000);
  })();
})();
