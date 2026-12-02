'use strict';
/* NodeLens · 后台管理 */
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  async function api(path, opts = {}) {
    const r = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
    if (r.status === 401) { location.href = '/login.html'; throw new Error('unauthorized'); }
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

  async function loadNodes() {
    const { nodes } = await api('/api/admin/nodes');
    const tb = $('#nodeTbl tbody');
    if (!nodes.length) {
      tb.innerHTML = '<tr><td colspan="5" style="color:#9aa3ad">还没有节点，先在上面新建一个。</td></tr>';
      return;
    }
    tb.innerHTML = nodes.map((n) => `
      <tr data-id="${n.id}">
        <td><div style="display:flex;align-items:center;gap:8px">
          <span class="ico" style="background:${n.online ? '#2f6fed' : '#94a3b8'}">${esc(nodeIni(n.name))}</span>
          <div><div style="font-weight:600">${esc(n.name)}</div><div style="color:#9aa3ad;font-size:11px">${esc(n.ip4 || '未上报')}</div></div>
        </div></td>
        <td>${n.online ? '<span class="badge on">在线</span>' : '<span class="badge off">离线</span>'}${n.enabled ? '' : ' <span class="badge">已禁用</span>'}</td>
        <td style="color:#5b6572">${esc(n.os || '—')}</td>
        <td style="color:#5b6572" title="${fmtTime(n.lastSeen)}">${timeAgo(n.lastSeen)}</td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn ghost sm" data-act="install" data-id="${n.id}">安装命令</button>
          <button class="btn ghost sm" data-act="toggle" data-id="${n.id}">${n.enabled ? '禁用' : '启用'}</button>
          <button class="btn ghost sm" data-act="rename" data-id="${n.id}">改名</button>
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
    $('#interval').value = s.interval;
  }

  async function loadSettings() {
    const s = await api('/api/admin/settings');
    $('#retention').value = s.retentionDays;
    $('#interval').value = s.interval;
  }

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
        } else if (btn.dataset.act === 'rename') {
          const name = prompt('新的节点名称', node.name);
          if (name && name.trim()) { await api(`/api/admin/nodes/${id}`, { method: 'PATCH', body: JSON.stringify({ name: name.trim() }) }); await loadNodes(); }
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
          const name = prompt('名称（显示在面板上）', probe.name);
          if (name == null) return;
          const def = probe.type === 'tcp' ? `${probe.host}:${probe.port}` : probe.host;
          const target = prompt(probe.type === 'tcp' ? '目标（host:端口）' : '目标（域名或 IP）', def);
          if (target == null) return;
          const body = {};
          if (name.trim()) body.name = name.trim();
          const t = target.trim();
          if (t) {
            if (probe.type === 'tcp') {
              const m = t.match(/^(.*):(\d{1,5})$/);
              if (!m) { alert('TCP 目标要写成 host:端口，例如 api.example.com:443'); return; }
              body.host = m[1];
              body.port = Number(m[2]);
            } else {
              body.host = t;
            }
          }
          if (!Object.keys(body).length) return;
          await api(`/api/admin/probes/${pid}`, { method: 'PATCH', body: JSON.stringify(body) });
          await loadProbes();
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
        body: JSON.stringify({ retentionDays: Number($('#retention').value), interval: Number($('#interval').value) }),
      });
      toast($('#setMsg'), '已保存（上报间隔对下一次上报生效）');
    } catch (err) { toast($('#setMsg'), err.message, false); }
  });

  $('#logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
    location.href = '/login.html';
  });

  (async function boot() {
    const me = await api('/api/me');
    $('#who').textContent = me.username;
    await Promise.all([loadNodes(), loadProbes(), loadUsers(), loadSettings()]);
    setInterval(() => { loadNodes().catch(() => {}); }, 20000);
  })();
})();
