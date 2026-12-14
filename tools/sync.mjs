#!/usr/bin/env node
/* 每次改动后的同步脚本：提交 + 升版本 + 推送到 GitHub dev 分支
 *
 * 用法：
 *   node tools/sync.mjs "提交说明"
 *   node tools/sync.mjs "提交说明" --no-bump
 *
 * 做的事情：
 *   1. 版本号末位 +1（1.0.7 → 1.0.8）
 *   2. 同步 manifest.json / popup.html / README.md 三处版本
 *   3. git add -A && git commit
 *   4. git push origin dev
 *
 * 令牌来源：Windows 凭据管理器（GitHub - https://api.github.com/niancgen）
 * 通过 git credential 自动使用，不落地明文。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);

const msg = process.argv[2];
const noBump = process.argv.includes('--no-bump');
if (!msg) {
  console.error('用法: node tools/sync.mjs "提交说明" [--no-bump]');
  process.exit(1);
}

function run(cmd, opts = {}) {
  return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: opts.inherit ? 'inherit' : 'pipe', ...opts });
}

/* ---------- 1) 版本号 +0.01（末位） ---------- */
if (!noBump) {
  const mf = ROOT + '/manifest.json';
  let m = readFileSync(mf, 'utf8');
  const cur = (m.match(/"version"\s*:\s*"([^"]+)"/) || [])[1];
  if (!cur) { console.error('❌ manifest.json 里找不到 version'); process.exit(1); }
  const parts = cur.split('.').map(Number);
  parts[2] = (parts[2] || 0) + 1;
  const next = parts.join('.');
  m = m.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${next}"`);
  writeFileSync(mf, m, 'utf8');
  console.log(`版本: ${cur} → ${next}`);

  const ph = ROOT + '/popup/popup.html';
  let h = readFileSync(ph, 'utf8');
  h = h.replace(/id="brandVersion">v[\d.]+</, `id="brandVersion">v${next}<`);
  writeFileSync(ph, h, 'utf8');

  const rd = ROOT + '/README.md';
  let r = readFileSync(rd, 'utf8');
  r = r.replace(/img\.shields\.io\/badge\/version-[^-\/]+-green/, `img.shields.io/badge/version-${next}-green`);
  writeFileSync(rd, r, 'utf8');
}

/* ---------- 2) 提交 ---------- */
run('git add -A');
const status = run('git status --short').trim();
if (!status) { console.log('没有需要提交的改动'); process.exit(0); }
console.log('改动:\n' + status);

run(`git commit -m "${msg.replace(/"/g, '\\"')}"`, { inherit: true });

/* ---------- 3) 推送 ---------- */
const branch = run('git branch --show-current').trim() || 'dev';
console.log(`推送到 origin/${branch} …`);
run(`git push origin ${branch}`, { inherit: true });
console.log('✅ 已提交并推送');
