#!/usr/bin/env node
'use strict';
/* NodeLens · 重置管理员密码
 *
 * 用法（在容器里）：
 *   docker compose exec nodelens node scripts/reset-admin.js 新密码
 *   docker compose exec nodelens node scripts/reset-admin.js 新密码 用户名
 *
 * 不带参数时生成随机密码并打印。
 * 不会删除任何数据；同时会清掉该用户的全部登录会话。
 */
const crypto = require('node:crypto');
const { userQ, db } = require('../server/src/db');
const { hashPassword } = require('../server/src/auth');

const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const username = args[1] || process.env.ADMIN_USER || 'admin';
const password = args[0] || crypto.randomBytes(9).toString('base64url');

if (password.length < 8) {
  console.error('密码至少 8 位');
  process.exit(1);
}

const row = userQ.byName.get(username);
const nowSec = Math.floor(Date.now() / 1000);

if (row) {
  userQ.pass.run(hashPassword(password), row.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
  console.log(`已重置 ${username} 的密码：${password}`);
} else {
  userQ.ins.run(username, hashPassword(password), 'admin', nowSec);
  console.log(`用户 ${username} 不存在，已新建管理员账号，密码：${password}`);
}
