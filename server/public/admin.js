'use strict';
/* NodeLens · 后台管理 */
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  async function api(path, opts = {}) {
    const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401) { location.href = '/login.html?next=/admin.html'; throw new Error('unauthorized'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || '请求失败');
    return data;
  }
  const toast = (el, text, ok = true) => {
    el.textContent = text;
    el.style.color = ok ? '#15803d' : '#c92a2a';
    setTimeout(() => { el.textContent = ''; }, 3000);
  };
  const fmtTime = (ts) => (ts ? new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '—');
  const timeAgo = (ts) => {
    if (!ts) return '从未';
    const d = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (d < 60) return d + ' 秒前';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
    return Math.floor(d / 86400) + ' 天前';
  };
  const installCmd = (token) => {
    const origin = location.origin.replace(/\/$/, '');
    return `curl -fsSL ${origin}/install.sh | bash -s -- --token ${token} --server ${origin}`;
  };

  let tokenShownFor = null;

  const nodeIni = (name) => {
    const s = String(name || '').trim();
    if (!s) return '?';
    const first = [...s][0];
    return /[A-Za-z0-9]/.test(first) ? s.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() : first;
  };

  /* 节点图标：识别出国家就显示国旗，否则退回首字母 */
  const nodeIcon = (n) => (n.country
    ? `<span class="ico" style="background:#fff;border:1px solid #e6e9ed;overflow:hidden;padding:0"><img src="/flags/${esc(n.country)}.svg" alt="${esc(n.country)}" style="width:100%;height:100%;object-fit:cover;display:block"></span>`
    : `<span class="ico" style="background:${n.online ? '#2f6fed' : '#94a3b8'}">${esc(nodeIni(n.name))}</span>`);

  async function loadNodes() {
    const { nodes } = await api('/api/admin/nodes');
    const tb = $('#nodeTbl tbody');
    if (!nodes.length) {
      tb.innerHTML = '<tr><td colspan="6" style="color:#9aa3ad">还没有节点，先在上面新建一个。</td></tr>';
      return;
    }
    tb.innerHTML = nodes.map((n) => `
      <tr data-id="${n.id}" draggable="true">
        <td><div style="display:flex;align-items:center;gap:8px">
          ${nodeIcon(n)}
          <div><div style="font-weight:600">${esc(n.name)}</div><div style="color:#9aa3ad;font-size:11px">${esc(n.ip4 || '—')}</div></div>
        </div></td>
        <td>${n.online ? '<span class="badge on">在线</span>' : '<span class="badge off">离线</span>'}${n.enabled ? '' : ' <span class="badge">已禁用</span>'}</td>
        <td style="color:#5b6572">${esc(n.os || '—')}</td>
        <td style="color:#5b6572;white-space:nowrap">${n.agentVersion
          ? `v${esc(n.agentVersion)}${n.agentOutdated ? ` <span class="badge${n.updatePending ? '' : ' off'}" title="${n.updatePending ? '已请求更新，等待节点下一次上报时执行' : `可更新到 v${esc(n.agentLatest || '')}`}">${n.updatePending ? '待更新' : '可更新'}</span>` : ''}`
          : '<span style="color:#9aa3ad" title="旧版 Agent 不上报版本号，也无法远程更新；重新运行安装命令即可升级">旧版</span>'}</td>
        <td style="color:#5b6572" title="${fmtTime(n.lastSeen)}">${timeAgo(n.lastSeen)}</td>
        <td style="text-align:right;white-space:nowrap">
          ${n.agentOutdated ? `<button class="btn ${n.updatePending ? 'ghost' : ''} sm" data-act="update" data-id="${n.id}" title="节点下一次上报时会自动下载 v${esc(n.agentLatest || '')} 并重启 Agent，期间可能短暂离线；失败会在下一轮自动重试">${n.updatePending ? '重试更新' : '更新 Agent'}</button>` : ''}
          <button class="btn ghost sm" data-act="install" data-id="${n.id}">安装命令</button>
          <button class="btn ghost sm" data-act="toggle" data-id="${n.id}">${n.enabled ? '禁用' : '启用'}</button>
          <button class="btn ghost sm" data-act="rename" data-id="${n.id}">编辑</button>
          <button class="btn ghost sm" data-act="reset" data-id="${n.id}">重置 token</button>
          <button class="btn danger sm" data-act="del" data-id="${n.id}">删除</button>
        </td>
      </tr>`).join('');
    window.__nodes = nodes;
  }

  function showInstall(node) {
    $('#installBox').innerHTML = `
      <div style="background:#f5f7f9;border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:14px">
        <div style="font-size:12px;color:#5b6572;margin-bottom:8px">
          在 <b>${esc(node.name)}</b> 上以 root 执行下面这条命令，agent 会自动装成 systemd 服务并开始上报：
        </div>
        <div class="cmd"><button class="copy" data-copy="${esc(installCmd(node.token || ''))}">复制</button>${esc(installCmd(node.token || ''))}</div>
        <div style="font-size:11px;color:#9aa3ad;margin-top:8px">token 只显示这一次；丢了可以点「安装命令」重新生成（旧 token 立即失效）。</div>
      </div>`;
  }

  async function loadUsers() {
    const { users, me } = await api('/api/admin/users');
    const tb = $('#userTbl tbody');
    tb.innerHTML = users.map((u) => `
      <tr>
        <td>${esc(u.username)}${u.id === me ? ' <span class="badge on">当前</span>' : ''}</td>
        <td style="color:#5b6572">${fmtTime(u.created_at)}</td>
        <td style="text-align:right">${u.id === me ? '' : `<button class="btn danger sm" data-del-user="${u.id}">删除</button>`}</td>
      </tr>`).join('');
  }

  async function loadSettings() {
    const s = await api('/api/admin/settings');
    $('#retention').value = s.retentionDays;
    $('#publicAccess').checked = s.publicAccess !== false;
    $('#interval').value = s.interval;

    /* 外观：壁纸 + 毛玻璃 */
    $('#wallUrl').value = s.wallpaperUrl || '';
    setWallPreview(s.wallpaperUrl || '');
    $('#glassOn').checked = !!s.glass;
    const op = Number(s.glassOpacity) || 55;
    $('#glassOpacity').value = op;
    $('#glassOpacity').disabled = !s.glass;
    $('#glassVal').textContent = op + '%';
  }

  function setWallPreview(url) {
    const box = $('#wallPreview');
    box.style.backgroundImage = url ? `url("${url.replace(/"/g, '%22')}")` : '';
  }

  /* ---------------- Telegram 告警 ---------------- */
  const A_RULE = { offline: '节点离线', cpu: 'CPU', mem: '内存', disk: '磁盘', load: '每核负载', trust: '可信度', test: '测试' };
  const A_ACTION = { firing: '告警', resolved: '恢复', test: '测试' };
  function updateAlertBadge(c) {
    const b = $('#alertBadge');
    if (!b) return;
    if (c && c.active) { b.className = 'badge on'; b.textContent = '已启用'; }
    else if (c && c.enabled) { b.className = 'badge off'; b.textContent = '待完成配置'; }
    else { b.className = 'badge'; b.textContent = '未启用'; }
  }
  function alertResultText(r) {
    if (r.status !== 'sent') return r.error || '发送失败';
    if (r.action === 'test') return 'Telegram 通道正常';
    if (r.rule === 'trust') return r.action === 'firing' ? '数据可信度异常' : '可信度已恢复';
    if (r.rule === 'offline') return r.action === 'firing' ? `离线约 ${Math.round(Number(r.value) || 0)} 秒` : '已恢复上报';
    const v = r.rule === 'load' ? (Number(r.value) || 0).toFixed(2) : (Number(r.value) || 0) + '%';
    return `当前 ${v}`;
  }
  function renderAlertHistory(rows) {
    const tb = $('#alertHistTbl tbody');
    if (!tb) return;
    if (!rows || !rows.length) {
      tb.innerHTML = '<tr><td colspan="6" style="color:#9aa3ad">还没有通知记录。保存配置后可以点「发送测试通知」，之后真实告警与恢复也会记录在这里。</td></tr>';
      return;
    }
    tb.innerHTML = rows.map((r) => `<tr title="${esc(r.text || '')}">
      <td style="white-space:nowrap">${esc(fmtTime(r.ts))}</td>
      <td>${esc(r.nodeName || '系统')}</td>
      <td>${esc(A_RULE[r.rule] || r.ruleLabel || r.rule)}</td>
      <td>${esc(A_ACTION[r.action] || r.action)}</td>
      <td><span class="badge ${r.status === 'sent' ? 'on' : 'off'}">${r.status === 'sent' ? '已发送' : '失败'}</span></td>
      <td style="color:${r.status === 'sent' ? 'var(--muted)' : '#c92a2a'}">${esc(alertResultText(r))}</td>
    </tr>`).join('');
  }
  function applyAlertConfig(c) {
    c = c || {};
    $('#alertEnabled').checked = !!c.enabled;
    $('#alertToken').value = '';
    $('#alertToken').placeholder = c.botTokenSet ? '已保存 Token，留空保持不变；粘贴新 Token 可替换' : '粘贴 Bot Token（保存后不回显）';
    $('#alertClearWrap').style.display = c.botTokenSet ? '' : 'none';
    $('#alertClearToken').checked = false;
    $('#alertChatId').value = c.chatId || '';
    $('#alertOfflineEnabled').checked = c.offlineEnabled !== false;
    $('#alertOfflineSec').value = c.offlineSec;
    $('#alertCpuEnabled').checked = c.cpuEnabled !== false;
    $('#alertCpuPct').value = c.cpuPct;
    $('#alertMemEnabled').checked = c.memEnabled !== false;
    $('#alertMemPct').value = c.memPct;
    $('#alertDiskEnabled').checked = c.diskEnabled !== false;
    $('#alertDiskPct').value = c.diskPct;
    $('#alertLoadEnabled').checked = c.loadEnabled !== false;
    $('#alertLoadPerCore').value = c.loadPerCore;
    $('#alertTrustEnabled').checked = c.trustEnabled !== false;
    $('#alertSustainSec').value = c.sustainSec;
    $('#alertRepeatSec').value = c.repeatSec;
    updateAlertBadge(c);
  }
  async function loadAlerts() {
    try {
      const st = await api('/api/admin/alerts');
      applyAlertConfig(st.config);
      renderAlertHistory(st.history);
    } catch (err) {
      renderAlertHistory([]);
      toast($('#alertMsg'), '告警设置加载失败：' + err.message, false);
    }
  }
  async function loadAlertHistory() {
    try {
      const st = await api('/api/admin/alerts');
      renderAlertHistory(st.history);
      updateAlertBadge(st.config);
    } catch { /* 保留上一次记录，下轮再试 */ }
  }

  $('#saveAlerts').addEventListener('click', async () => {
    const btn = $('#saveAlerts');
    btn.disabled = true;
    try {
      const body = {
        enabled: $('#alertEnabled').checked,
        chatId: $('#alertChatId').value,
        offlineEnabled: $('#alertOfflineEnabled').checked,
        offlineSec: Number($('#alertOfflineSec').value),
        cpuEnabled: $('#alertCpuEnabled').checked,
        cpuPct: Number($('#alertCpuPct').value),
        memEnabled: $('#alertMemEnabled').checked,
        memPct: Number($('#alertMemPct').value),
        diskEnabled: $('#alertDiskEnabled').checked,
        diskPct: Number($('#alertDiskPct').value),
        loadEnabled: $('#alertLoadEnabled').checked,
        loadPerCore: Number($('#alertLoadPerCore').value),
        trustEnabled: $('#alertTrustEnabled').checked,
        sustainSec: Number($('#alertSustainSec').value),
        repeatSec: Number($('#alertRepeatSec').value),
      };
      const token = $('#alertToken').value.trim();
      if (token) body.botToken = token;
      if ($('#alertClearToken').checked) body.clearBotToken = true;
      const st = await api('/api/admin/alerts', { method: 'PATCH', body: JSON.stringify(body) });
      applyAlertConfig(st.config);
      renderAlertHistory(st.history);
      toast($('#alertMsg'), st.config.active ? '已保存，Telegram 告警已启用' : '已保存（Telegram 告警未启用）');
    } catch (err) {
      toast($('#alertMsg'), err.message, false);
    } finally { btn.disabled = false; }
  });

  $('#testAlert').addEventListener('click', async () => {
    const btn = $('#testAlert');
    btn.disabled = true;
    $('#alertMsg').style.color = 'var(--muted)';
    $('#alertMsg').textContent = '正在发送测试通知…';
    try {
      const r = await api('/api/admin/alerts/test', { method: 'POST', body: '{}' });
      $('#alertMsg').style.color = '#15803d';
      $('#alertMsg').textContent = r.message || '测试通知已发送';
      await loadAlertHistory();
    } catch (err) {
      $('#alertMsg').style.color = '#c92a2a';
      $('#alertMsg').textContent = err.message;
      await loadAlertHistory();
    } finally { btn.disabled = false; }
  });
  $('#refreshAlerts').addEventListener('click', async () => {
    await loadAlertHistory();
    toast($('#alertMsg'), '通知记录已刷新');
  });

  /* ---------------- 网络延迟目标 ---------------- */
  async function loadProbes() {
    const { probes } = await api('/api/admin/probes');
    const tb = $('#probeTbl tbody');
    if (!probes.length) {
      tb.innerHTML = '<tr><td colspan="6" style="color:#9aa3ad">还没有延迟目标，在下面添加一个（例如 1.1.1.1 的 ICMP，或 443 端口的 TCP）。</td></tr>';
      return;
    }
    tb.innerHTML = probes.map((p) => `<tr>
      <td style="font-weight:600">${esc(p.name)}</td>
      <td><span class="badge ${p.type === 'tcp' ? '' : 'on'}">${p.type === 'tcp' ? 'TCP' : 'ICMP'}</span></td>
      <td style="color:#5b6572;font-family:ui-monospace,SFMono-Regular,monospace">${esc(p.host)}</td>
      <td style="color:#5b6572">${p.type === 'tcp' ? p.port : '—'}</td>
      <td>${p.enabled ? '<span class="badge on">启用</span>' : '<span class="badge">停用</span>'}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn ghost sm" data-pact="edit" data-id="${p.id}">编辑</button>
        <button class="btn ghost sm" data-pact="toggle" data-id="${p.id}">${p.enabled ? '停用' : '启用'}</button>
        <button class="btn danger sm" data-pact="del" data-id="${p.id}">删除</button>
      </td>
    </tr>`).join('');
    window.__probes = probes;
  }

  function syncProbePort() {
    const tcp = $('#pType').value === 'tcp';
    $('#pPort').disabled = !tcp;
    if (!tcp) $('#pPort').value = '';
  }

  /* ---------------- 弹窗 ---------------- */
  let countryMap = {};
  async function loadCountries() {
    try { countryMap = (await api('/api/admin/countries')).countries || {}; } catch { countryMap = {}; }
    const sel = $('#nmCountry');
    if (!sel) return;
    const opts = Object.entries(countryMap)
      .sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'zh-CN'))
      .map(([cc, name]) => `<option value="${cc}">${esc(name)}（${cc.toUpperCase()}）</option>`)
      .join('');
    sel.innerHTML = `<option value="">自动识别</option>${opts}`;
  }
  function closeModals() {
    document.querySelectorAll('.modal.open').forEach((m) => m.classList.remove('open'));
  }
  function openModal(id) {
    closeModals();
    $('#' + id).classList.add('open');
  }

  let editingNode = null;
  function openNodeEdit(node) {
    editingNode = node;
    $('#nmName').value = node.name || '';
    $('#nmCountry').value = node.countryAuto ? '' : (node.country || '');
    openModal('nodeModal');
    setTimeout(() => $('#nmName').focus(), 30);
  }

  let editingProbe = null;
  function syncEditPort() {
    const tcp = $('#pmType').value === 'tcp';
    $('#pmPort').disabled = !tcp;
    if (!tcp) $('#pmPort').value = '';
  }
  function openProbeEdit(p) {
    editingProbe = p;
    $('#pmName').value = p.name || '';
    $('#pmType').value = p.type === 'tcp' ? 'tcp' : 'icmp';
    $('#pmHost').value = p.host || '';
    $('#pmPort').value = p.type === 'tcp' ? p.port : '';
    syncEditPort();
    openModal('probeModal');
    setTimeout(() => $('#pmName').focus(), 30);
  }

  $('#nmSave').addEventListener('click', async () => {
    if (!editingNode) return;
    const name = $('#nmName').value.trim();
    if (!name) return alert('节点名称不能为空');
    try {
      await api(`/api/admin/nodes/${editingNode.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, country: $('#nmCountry').value }),
      });
      closeModals();
      await loadNodes();
    } catch (err) { alert(err.message); }
  });

  $('#pmType').addEventListener('change', syncEditPort);
  $('#pmSave').addEventListener('click', async () => {
    if (!editingProbe) return;
    const name = $('#pmName').value.trim();
    const type = $('#pmType').value;
    const host = $('#pmHost').value.trim();
    const port = $('#pmPort').value.trim();
    if (!name) return alert('请填写名称');
    if (!host) return alert('请填写目标地址');
    if (type === 'tcp' && !/^\d{1,5}$/.test(port)) return alert('TCP 目标需要填写 1-65535 的端口');
    try {
      await api(`/api/admin/probes/${editingProbe.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name, type, host, port: type === 'tcp' ? Number(port) : 0 }),
      });
      closeModals();
      await loadProbes();
    } catch (err) { alert(err.message); }
  });

  /* 点遮罩或取消按钮关闭 */
  document.addEventListener('click', (e) => {
    if (e.target.classList && e.target.classList.contains('modal')) closeModals();
    if (e.target.closest('[data-close]')) closeModals();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });

  /* 节点拖动排序 */
  let dragId = null;
  const rowsOf = () => [...document.querySelectorAll('#nodeTbl tbody tr[data-id]')];
  function clearDragState() {
    document.querySelectorAll('#nodeTbl tbody tr').forEach((tr) => tr.classList.remove('dragging', 'drag-over'));
    dragId = null;
  }
  async function persistOrder() {
    const ids = rowsOf().map((tr) => Number(tr.dataset.id)).filter(Boolean);
    if (!ids.length) return;
    try {
      await api('/api/admin/nodes/order', { method: 'PATCH', body: JSON.stringify({ ids }) });
    } catch (err) { alert(err.message); }
    await loadNodes();
  }
  document.addEventListener('dragstart', (e) => {
    const tr = e.target.closest('#nodeTbl tbody tr[data-id]');
    if (!tr) return;
    dragId = Number(tr.dataset.id);
    tr.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', String(dragId)); } catch { /* ignore */ }
  });
  document.addEventListener('dragover', (e) => {
    const tr = e.target.closest('#nodeTbl tbody tr[data-id]');
    if (!tr || dragId == null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    document.querySelectorAll('#nodeTbl tbody tr.drag-over').forEach((x) => x.classList.remove('drag-over'));
    if (Number(tr.dataset.id) !== dragId) tr.classList.add('drag-over');
  });
  document.addEventListener('drop', async (e) => {
    const tr = e.target.closest('#nodeTbl tbody tr[data-id]');
    if (!tr || dragId == null) return;
    e.preventDefault();
    const src = document.querySelector(`#nodeTbl tbody tr[data-id="${dragId}"]`);
    if (src && src !== tr) {
      const r = tr.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      tr.parentNode.insertBefore(src, after ? tr.nextSibling : tr);
    }
    clearDragState();
    await persistOrder();
  });
  document.addEventListener('dragend', clearDragState);

  /* ---------------- 事件 ---------------- */
  document.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy]');
    if (copyBtn) {
      try { await navigator.clipboard.writeText(copyBtn.dataset.copy); copyBtn.textContent = '已复制'; } catch { copyBtn.textContent = '复制失败'; }
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
      return;
    }

    const btn = e.target.closest('[data-act]');
    if (btn) {
      const id = Number(btn.dataset.id);
      const node = (window.__nodes || []).find((n) => n.id === id);
      if (!node) return;
      try {
        if (btn.dataset.act === 'install') {
          showInstall(node);
        } else if (btn.dataset.act === 'reset') {
          if (confirm('重置 token 会让旧 token 立即失效，需要在机器上重新执行安装命令。继续？')) {
            const r = await api(`/api/admin/nodes/${id}`, { method: 'PATCH', body: JSON.stringify({ resetToken: true }) });
            node.token = r.token;
            showInstall(node);
          }
        } else if (btn.dataset.act === 'toggle') {
          await api(`/api/admin/nodes/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !node.enabled }) });
          await loadNodes();
        } else if (btn.dataset.act === 'update') {
          if (!confirm(`向「${node.name}」下发 Agent 更新？\n\n节点会在下一次上报时自动下载 v${node.agentLatest || '新版本'} 并重启 Agent，期间可能短暂离线；若节点当前离线则会等它上线后再执行。`)) return;
          const r = await api(`/api/admin/nodes/${id}`, { method: 'PATCH', body: JSON.stringify({ updateAgent: true }) });
          await loadNodes();
          alert(r.pending ? `已向「${node.name}」下发更新请求，等待节点回报版本号。` : '更新请求已发送。');
        } else if (btn.dataset.act === 'rename') {
          openNodeEdit(node);
        } else if (btn.dataset.act === 'del') {
          if (confirm(`删除节点「${node.name}」及其所有历史数据？`)) {
            await api(`/api/admin/nodes/${id}`, { method: 'DELETE' });
            await loadNodes();
          }
        }
      } catch (err) { alert(err.message); }
      return;
    }

    const delUser = e.target.closest('[data-del-user]');
    if (delUser) {
      if (confirm('删除该账号？')) {
        try { await api(`/api/admin/users/${delUser.dataset.delUser}`, { method: 'DELETE' }); await loadUsers(); }
        catch (err) { alert(err.message); }
      }
    }

    const pb = e.target.closest('[data-pact]');
    if (pb) {
      const pid = Number(pb.dataset.id);
      const probe = (window.__probes || []).find((p) => p.id === pid);
      if (!probe) return;
      try {
        if (pb.dataset.pact === 'edit') {
          openProbeEdit(probe);
        } else if (pb.dataset.pact === 'toggle') {
          await api(`/api/admin/probes/${pid}`, { method: 'PATCH', body: JSON.stringify({ enabled: !probe.enabled }) });
          await loadProbes();
        } else if (pb.dataset.pact === 'del') {
          if (confirm(`删除延迟目标「${probe.name}」及其历史延迟数据？`)) {
            await api(`/api/admin/probes/${pid}`, { method: 'DELETE' });
            await loadProbes();
          }
        }
      } catch (err) { alert(err.message); }
    }
  });

  $('#pType').addEventListener('change', syncProbePort);

  $('#addProbe').addEventListener('click', async () => {
    const type = $('#pType').value;
    try {
      await api('/api/admin/probes', {
        method: 'POST',
        body: JSON.stringify({
          name: $('#pName').value.trim(),
          type,
          host: $('#pHost').value.trim(),
          port: type === 'tcp' ? Number($('#pPort').value) || 0 : 0,
        }),
      });
      $('#pName').value = ''; $('#pHost').value = ''; $('#pPort').value = '';
      await loadProbes();
    } catch (err) { alert(err.message); }
  });

  $('#addNode').addEventListener('click', async () => {
    const name = $('#newName').value.trim();
    try {
      const r = await api('/api/admin/nodes', { method: 'POST', body: JSON.stringify({ name: name || '新节点' }) });
      $('#newName').value = '';
      const { nodes } = await api('/api/admin/nodes');
      const node = nodes.find((n) => n.id === r.id);
      tokenShownFor = r.id;
      showInstall({ ...node, token: r.token });
      await loadNodes();
    } catch (err) { alert(err.message); }
  });

  $('#addUser').addEventListener('click', async () => {
    try {
      await api('/api/admin/users', { method: 'POST', body: JSON.stringify({ username: $('#newUser').value.trim(), password: $('#newPass').value }) });
      $('#newUser').value = ''; $('#newPass').value = '';
      await loadUsers();
    } catch (err) { alert(err.message); }
  });

  $('#changePass').addEventListener('click', async () => {
    try {
      await api('/api/admin/password', { method: 'POST', body: JSON.stringify({ old: $('#oldPass').value, new: $('#newPass2').value }) });
      $('#oldPass').value = ''; $('#newPass2').value = '';
      toast($('#passMsg'), '密码已更新');
    } catch (err) { toast($('#passMsg'), err.message, false); }
  });

  $('#saveSettings').addEventListener('click', async () => {
    try {
      await api('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          retentionDays: Number($('#retention').value),
          interval: Number($('#interval').value),
          publicAccess: $('#publicAccess').checked,
        }),
      });
      toast($('#setMsg'), '已保存（上报间隔对下一次上报生效）');
    } catch (err) { toast($('#setMsg'), err.message, false); }
  });

  /* 外观：壁纸链接 / 毛玻璃开关 / 透明度 */
  $('#glassOn').addEventListener('change', () => {
    $('#glassOpacity').disabled = !$('#glassOn').checked;
  });
  $('#glassOpacity').addEventListener('input', () => {
    $('#glassVal').textContent = $('#glassOpacity').value + '%';
  });
  const isWallUrl = (u) => !u || /^https?:\/\//i.test(u) || /^\/[^/]/.test(u);
  let wallTimer = null;
  $('#wallUrl').addEventListener('input', () => {
    clearTimeout(wallTimer);
    const v = $('#wallUrl').value.trim();
    wallTimer = setTimeout(() => setWallPreview(isWallUrl(v) ? v : ''), 300);
  });
  $('#saveAppearance').addEventListener('click', async () => {
    const url = $('#wallUrl').value.trim();
    if (url && !isWallUrl(url)) return toast($('#appMsg'), '壁纸链接要是 http(s) 地址，或以 / 开头的面板内路径', false);
    try {
      await api('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          wallpaperUrl: url,
          glass: $('#glassOn').checked,
          glassOpacity: Number($('#glassOpacity').value),
        }),
      });
      toast($('#appMsg'), '已保存，打开面板即可看到效果');
    } catch (err) { toast($('#appMsg'), err.message, false); }
  });

  /* ---------------- 数据可信度（管理员完整明细） ---------------- */
  const T_LABEL = { ok: '可信', warn: '基本可信', bad: '数据异常' };
  const T_KIND = { defer: '分批补记', drift: '小幅回落', reset: '计数重置/回落', shared: '疑似共用 token' };
  const tSize = (bytes) => {
    const n = Math.max(0, Number(bytes) || 0);
    if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + ' TB';
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return Math.round(n) + ' B';
  };
  const tDur = (sec) => {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 60) return sec + ' 秒';
    const m = Math.floor(sec / 60);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60), rm = m % 60;
    if (h < 24) return rm ? `${h} 小时 ${rm} 分钟` : `${h} 小时`;
    const d = Math.floor(h / 24), rh = h % 24;
    return rh ? `${d} 天 ${rh} 小时` : `${d} 天`;
  };
  const tDate = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const pad = (n) => String(n).padStart(2, '0');

  function trustAdminNodeHTML(n) {
    const c24 = n.coverage24h || {};
    const c30 = n.coverage30d || {};
    const cad = n.cadence || {};
    const a = n.agent || {};
    const t = n.traffic || {};
    const g24 = t.guard24h || { defer: 0, drift: 0, reset: 0, shared: 0 };
    const g7 = t.guard7d || { defer: 0, drift: 0, reset: 0, shared: 0 };
    const pend = t.pendingBytes || { rx: 0, tx: 0, total: 0 };
    const pct24 = c24.pct == null ? '—' : Number(c24.pct).toFixed(1) + '%';
    const pct30 = c30.pct == null ? '—' : Number(c30.pct).toFixed(1) + '%';
    const guardLevel = g24.shared > 0 ? 'bad' : (g24.reset > 0 || (g24.drift || 0) > 0 || pend.total > 0 ? 'warn' : 'ok');
    const guardLabel = g24.shared > 0 ? '发现异常' : (pend.total > 0 ? '补记中' : ((g24.reset > 0 || (g24.drift || 0) > 0) ? '有提示' : '正常'));
    const events = Array.isArray(t.events) ? t.events : [];
    const gaps = c24.gaps || [];
    const agentCls = a.level === 'ok' ? 'ok' : 'warn';
    const issues = (n.issues || []).slice();
    return `<div class="atnode level-${esc(n.level)}" data-trust-admin="${esc(n.id)}">
      <div class="at-head">
        <div class="at-title">
          <b>${esc(n.name)}</b>
          ${n.enabled ? '' : '<span class="badge">已禁用</span>'}
          ${n.online ? '<span class="badge on">在线</span>' : '<span class="badge off">离线</span>'}
          <span class="tlevel ${esc(n.level)}">${esc(n.label || T_LABEL[n.level] || n.level)}</span>
        </div>
        <div class="at-sum">${esc(n.summary || '')}</div>
      </div>
      <div class="at-grid">
        <div class="at-cell">
          <span>近 24 小时观测覆盖率</span>
          <strong class="${c24.nodeGapCount ? (c24.pct != null && c24.pct < 50 ? 'bad' : 'warn') : ''}">${pct24}</strong>
          <small>节点自身缺口 ${c24.nodeGapCount || 0} 段 · 共 ${tDur(c24.missingSec)}；可观测 ${tDur(c24.observedSec)}（已扣除全局缺口）</small>
        </div>
        <div class="at-cell">
          <span>近 30 天原始样本覆盖</span>
          <strong class="${c30.pct != null && c30.pct < 99.5 && !c30.retentionLimited ? 'warn' : ''}">${pct30}</strong>
          <small>原始样本 ${c30.presentHours || 0} 小时 / 应有 ${c30.expectedHours || 0} 小时（约 ${((Number(c30.presentHours) || 0) / 24).toFixed(1)} / ${Number(c30.expectedDays || 0).toFixed(1)} 天）；数据保留 ${c30.retentionDays || 0} 天${c30.retentionLimited ? '（少于 30 天，历史流量仍按日聚合保存）' : ''}</small>
        </div>
        <div class="at-cell">
          <span>Agent 版本</span>
          <strong class="${agentCls}">${a.version ? 'v' + esc(a.version) : '旧版'}</strong>
          <small>${esc(a.label || '—')} · 最新 v${esc(a.latest || '—')}${a.updatePending ? ` · 已下发更新请求 ${tDate(a.updateRequestedAt)}` : ''}${a.outdated || a.unknown ? ' · 需重新执行安装命令或等待一键更新' : ''}</small>
        </div>
        <div class="at-cell">
          <span>上报节奏（近 24 小时）</span>
          <strong>${cad.p50Sec == null ? '—' : esc(cad.p50Sec) + ' s'}</strong>
          <small>P50 / P95 ${cad.p95Sec == null ? '—' : esc(cad.p95Sec) + ' s'} / 最大 ${cad.maxSec == null ? '—' : esc(cad.maxSec) + ' s'} · ${cad.samples || 0} 个样本；长间隔（&gt;${cad.gapLimitSec || 0}s）${cad.longIntervals || 0} 次 · 面板设置 ${cad.settingSec || 0}s</small>
        </div>
        <div class="at-cell">
          <span>流量防呆事件（24h / 7d）</span>
          <strong class="${guardLevel}">${guardLabel}</strong>
          <small>24h：补记 ${g24.defer} / 小回落 ${g24.drift || 0} / 重置 ${g24.reset} / 共用 ${g24.shared}　7d：${g7.defer} / ${g7.drift || 0} / ${g7.reset} / ${g7.shared}</small>
        </div>
        <div class="at-cell">
          <span>待补记余量</span>
          <strong class="${pend.total > 0 ? 'warn' : ''}">${tSize(pend.total)}</strong>
          <small>入站 rx ${tSize(pend.rx)} · 出站 tx ${tSize(pend.tx)} · 最近入账 ${t.lastIngestTs ? tDate(t.lastIngestTs) : '—'}</small>
        </div>
      </div>
      <div class="at-note">${esc(t.note || '')}<br>近 24h 入站 ${tSize(t.rx24hBytes)} · 出站 ${tSize(t.tx24hBytes)} · 单样本最大 ${tSize(t.maxSampleBytes)} · ≥200MB 样本 ${t.largeSamples || 0} 个 · uptime 回退（重启）${n.reboots24h || 0} 次</div>
      <ul class="at-issues">
        ${issues.map((i) => `<li class="${esc(i.level)}"><i></i><span>${esc(i.text)}</span></li>`).join('')}
        ${a.level !== 'ok' ? `<li class="info"><i></i><span>运维提示：${esc(a.label || 'Agent 版本落后')}${a.updatePending ? '（已请求更新，等待节点下一次上报）' : ''}</span></li>` : ''}
        ${!issues.length && a.level === 'ok' ? '<li class="ok"><i></i><span>未发现数据异常</span></li>' : ''}
      </ul>
      <details class="at-details" data-at-detail="${esc(n.id)}">
        <summary>缺口与事件台账明细</summary>
        <div class="at-sub">近 24 小时节点自身缺口（${c24.nodeGapCount || 0} 段，共 ${tDur(c24.missingSec)}）</div>
        ${gaps.length ? `<ul class="at-list">${gaps.map((g) => `<li><span>${tDate(g.from)} – ${tDate(g.to)}</span><em>${tDur(g.durationSec)}</em></li>`).join('')}</ul>${c24.gapsTruncated ? '<div class="at-small">仅显示最近 20 段</div>' : ''}` : '<div class="at-small">没有节点自身缺口</div>'}
        <div class="at-sub">流量防呆事件台账（近 7 天${events.length ? '，最近 ' + events.length + ' 条' : ''}）</div>
        ${events.length ? `<table class="tbl at-ev"><thead><tr><th>时间</th><th>类型</th><th>方向</th><th style="text-align:right">数值（补记=原应记增量；重置/共用=当时累计读数）</th></tr></thead><tbody>${events.map((e) => `<tr><td>${tDate(e.ts)}</td><td>${esc(T_KIND[e.kind] || e.kind)}</td><td>${e.direction === 'rx' ? '入站 rx' : e.direction === 'tx' ? '出站 tx' : esc(e.direction || '—')}</td><td style="text-align:right">${tSize(e.bytes)}</td></tr>`).join('')}</tbody></table>` : '<div class="at-small">近 7 天无防呆事件记录（事件台账从 v1.2.0 开始记录）</div>'}
      </details>
    </div>`;
  }

  function trustAdminHTML(data) {
    const o = data.overall || {};
    const counts = o.counts || {};
    const gg = o.globalGaps || [];
    const adv = o.advisories || {};
    const nodes = data.nodes || [];
    const ico = o.level === 'ok' ? '✓' : o.level === 'bad' ? '!' : '△';
    const shown = gg.slice(-8);
    return `<div class="at-overall level-${esc(o.level || 'warn')}">
        <div class="at-overall-main">
          <span class="at-ico">${ico}</span>
          <div><b>${esc(o.label || '数据可信度')}</b><p>${esc(o.summary || '')}</p></div>
        </div>
        <div class="at-meta">
          <span>启用节点 ${counts.total || 0} 台（在线 ${counts.online || 0}） · 可信 ${counts.ok || 0} · 有提示 ${counts.warn || 0} · 异常 ${counts.bad || 0}${counts.disabled ? ` · 已禁用 ${counts.disabled} 台` : ''}</span>
          <span>诊断时间 ${tDate(data.generatedAt)} · 面板 v${esc(data.version || '')} · Agent 最新 v${esc(data.agentLatest || '')}</span>
          <span>Agent 状态：${esc(adv.text || '—')}</span>
        </div>
      </div>
      ${gg.length ? `<div class="at-global">
        <b>全局观测缺口 ${o.globalGapCount || gg.length} 段 · 共 ${tDur(o.globalGapSec)}</b>
        <span>区间内所有节点均无上报（面板未采集或整体网络中断），不计入各节点覆盖率。</span>
        <ul>${shown.map((g) => `<li><span>${tDate(g.from)} – ${tDate(g.to)}</span><em>${tDur(g.durationSec)}</em></li>`).join('')}</ul>
        ${gg.length > shown.length ? `<div class="at-small">仅显示最近 ${shown.length} 段</div>` : ''}
      </div>` : ''}
      ${nodes.length ? nodes.map(trustAdminNodeHTML).join('') : '<div class="hint-line">还没有节点。</div>'}
      <div class="at-foot">${(data.notes || []).map((n) => `<div>· ${esc(n)}</div>`).join('')}</div>`;
  }

  let trustAdminInFlight = null;
  function setTrustAdminHint(text) {
    const hint = $('#trustAdminHint');
    if (hint) hint.textContent = text;
  }
  async function loadAdminTrust() {
    const box = $('#trustAdminBox');
    if (!box) return;
    if (trustAdminInFlight) return trustAdminInFlight;
    /* 自动刷新时保留管理员已展开的「缺口与事件台账」，不把页面状态刷没 */
    const opened = new Set([...box.querySelectorAll('.atnode[data-trust-admin] details[open]')]
      .map((d) => d.closest('.atnode').dataset.trustAdmin).filter(Boolean));
    trustAdminInFlight = (async () => {
      try {
        const data = await api('/api/admin/trust');
        if (!box.isConnected) return;
        box.innerHTML = trustAdminHTML(data);
        for (const id of opened) {
          const nodeEl = [...box.querySelectorAll('.atnode[data-trust-admin]')].find((el) => el.dataset.trustAdmin === id);
          const detail = nodeEl && nodeEl.querySelector('details.at-details');
          if (detail) detail.open = true;
        }
        setTrustAdminHint('每 30 秒自动刷新');
      } catch (err) {
        /* 自动刷新偶发失败时保留上一次有效结果；首次加载失败才显示错误占位 */
        if (!box.querySelector('.atnode, .at-overall')) {
          box.innerHTML = `<div class="hint-line" style="color:#c02525">数据可信度加载失败：${esc(err.message)}</div>`;
        }
        setTrustAdminHint('更新失败，稍后自动重试');
      }
    })().finally(() => { trustAdminInFlight = null; });
    return trustAdminInFlight;
  }

  $('#trustAdminRefresh').addEventListener('click', async () => {
    const btn = $('#trustAdminRefresh');
    btn.disabled = true;
    try { await loadAdminTrust(); } finally { btn.disabled = false; }
  });

  async function loadVersion() {
    try {
      const h = await api('/api/health');
      const pv = $('#panelVer'); if (pv) pv.textContent = 'v' + h.version;
      const av = $('#agentLatestVer'); if (av) av.textContent = 'v' + h.agentVersion;
      const foot = $('#app-version'); if (foot) foot.textContent = ' · v' + h.version;
    } catch { /* 忽略 */ }
  }

  $('#checkUpdate').addEventListener('click', async () => {
    const btn = $('#checkUpdate');
    const msg = $('#updateMsg');
    const box = $('#updateBox');
    btn.disabled = true;
    msg.style.color = 'var(--muted)';
    msg.textContent = '正在检查…';
    box.style.display = 'none';
    try {
      const r = await api('/api/admin/update-check');
      if (!r.latest) {
        msg.style.color = '#b4540a';
        msg.textContent = '检查失败：' + (r.error || '没有获取到版本信息');
        box.style.display = '';
        box.innerHTML = `可稍后重试，或直接查看 <a href="https://github.com/zihaocx/nodelens/releases" target="_blank" rel="noopener" style="color:var(--accent)">GitHub Releases</a>。`;
        return;
      }
      if (r.hasUpdate) {
        msg.style.color = '#b4540a';
        msg.textContent = `发现新版本 v${esc(r.latest)}（当前 v${esc(r.current)}）`;
        box.style.display = '';
        box.innerHTML = `<div>升级命令：<code>${esc(r.upgrade)}</code>（在部署目录执行；数据卷 ./data 会保留）</div>
          <div style="margin-top:4px"><a href="${esc(r.releaseUrl)}" target="_blank" rel="noopener" style="color:var(--accent)">查看 Release 发布说明 →</a></div>`;
      } else {
        msg.style.color = '#15803d';
        msg.textContent = r.latest === r.current
          ? `当前已是最新版本 v${esc(r.current)}`
          : `当前版本 v${esc(r.current)} 已经很新（最新 Release 是 v${esc(r.latest)}）`;
      }
    } catch (err) {
      msg.style.color = '#c02525';
      msg.textContent = '检查失败：' + err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
    location.href = '/login.html?next=/admin.html';
  });

  (async function boot() {
    const me = await api('/api/me');
    $('#who').textContent = me.username;
    await Promise.all([loadNodes(), loadAdminTrust(), loadProbes(), loadUsers(), loadSettings(), loadAlerts(), loadCountries(), loadVersion()]);
    setInterval(() => { loadNodes().catch(() => {}); }, 20000);
    /* 可信度诊断每 30 秒自动刷新；页面在后台标签页时暂停，回到前台立即补一次 */
    setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      loadAdminTrust().catch(() => {});
    }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') loadAdminTrust().catch(() => {});
    });
    setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      loadAlertHistory();
    }, 30000);
  })();
})();
