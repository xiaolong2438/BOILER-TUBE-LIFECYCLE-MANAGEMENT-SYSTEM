#!/usr/bin/env node
/**
 * dist 产物同步工具
 * ------------------------------------------------------------
 * 背景：本项目无构建链，dist/ 是手工产物，但集成测试要求它与源码逐字节一致。
 * 手工 cp 极易漏抄，所以收敛成一条命令。
 *
 * 用法：
 *   node scripts/sync-dist.mjs            # 同步（复制 + 清理 dist 中已删除的文件）
 *   node scripts/sync-dist.mjs --check    # 只检查，不写盘；有差异时退出码 1
 *
 * 同步范围（与 .github/workflows/deploy-cloudflare-pages.yml 保持一致）：
 *   炉管全生命周期管理系统.html → dist/index.html
 *   login.html                  → dist/login.html
 *   assets/**                   → dist/assets/**
 *   _headers、_routes.json      → dist/（Cloudflare Pages 缓存与 Functions 路由配置）
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const CHECK_ONLY = process.argv.includes('--check');

const HTML_PAIRS = [
  ['炉管全生命周期管理系统.html', 'dist/index.html'],
  ['login.html', 'dist/login.html']
];

/* Cloudflare Pages 配置：静态资源缓存头与 Functions 路由范围 */
const PAGES_CONFIG_FILES = ['_headers', '_routes.json'];

function walk(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, base, out);
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out;
}

function sameFile(a, b) {
  if (!existsSync(a) || !existsSync(b)) return false;
  return readFileSync(a).equals(readFileSync(b));
}

function sameBuffer(buf, dst) {
  if (!existsSync(dst)) return false;
  return buf.equals(readFileSync(dst));
}

const srcAssets = join(ROOT, 'assets');
const dstAssets = join(DIST, 'assets');
const srcFiles = walk(srcAssets);
const dstFiles = walk(dstAssets);

/* 按文件内容计算 8 位短哈希，自动写入入口 HTML 的 ?v= 缓存版本戳。
 * 文本资源先归一到 LF 再哈希：仓库以 LF 存储，Windows 工作区是 CRLF，
 * 若直接按原始字节计算，本地与 CI 会得到不同版本戳，dist 检查随之失败。 */
const TEXT_ASSET = /\.(?:js|mjs|css|html|json|svg|txt|md|csv|map)$/i;
const hashSource = file => TEXT_ASSET.test(file)
  ? Buffer.from(readFileSync(file).toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
  : readFileSync(file);
const assetHashes = new Map();
const lazyVersions = {};
for (const rel of srcFiles) {
  const key = 'assets/' + rel;
  const hash = createHash('sha256').update(hashSource(join(srcAssets, rel))).digest('hex').slice(0, 8);
  assetHashes.set(key, hash);
  if (rel.startsWith('app/') && rel.endsWith('.js')) lazyVersions[key] = hash;
}

function stampHtml(htmlText) {
  let out = htmlText.replace(/(href|src)="(\.?\/?assets\/[^"?#]+)(?:\?v=[0-9a-f]{8})?"/g, (full, attr, rawPath) => {
    const norm = rawPath.replace(/^\.\//, '').replace(/^\//, '');
    const hash = assetHashes.get(norm);
    return hash ? `${attr}="${rawPath}?v=${hash}"` : full;
  });
  if (out.includes('assets/app/lazy-v1.js')) {
    const versionScript = `<script data-bt-asset-v>window.__BT_ASSET_V__=${JSON.stringify(lazyVersions)};</script>\n`;
    out = out.replace(/<script\s+src="assets\/app\/lazy-v1\.js(?:\?v=[0-9a-f]{8})?"/, versionScript + '$&');
  }
  return Buffer.from(out, 'utf8');
}

const actions = [];

/* 1. 两个入口页面（自动注入资源内容哈希版本戳） */
for (const [from, to] of HTML_PAIRS) {
  const src = join(ROOT, from);
  const dst = join(ROOT, to);
  if (!existsSync(src)) {
    actions.push({ kind: 'missing-source', path: from });
    continue;
  }
  const stamped = stampHtml(readFileSync(src, 'utf8'));
  if (sameBuffer(stamped, dst)) continue;
  actions.push({ kind: existsSync(dst) ? 'update' : 'create', path: to, from });
  if (!CHECK_ONLY) {
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, stamped);
  }
}

/* 2. Cloudflare Pages 配置（_headers / _routes.json），缺失视为错误 */
for (const name of PAGES_CONFIG_FILES) {
  const src = join(ROOT, name);
  const dst = join(DIST, name);
  if (!existsSync(src)) {
    actions.push({ kind: 'missing-source', path: name });
    continue;
  }
  if (sameFile(src, dst)) continue;
  actions.push({ kind: existsSync(dst) ? 'update' : 'create', path: 'dist/' + name, from: name });
  if (!CHECK_ONLY) {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

/* 3. assets 目录整体同步 */
for (const rel of srcFiles) {
  const src = join(srcAssets, rel);
  const dst = join(dstAssets, rel);
  if (sameFile(src, dst)) continue;
  actions.push({ kind: existsSync(dst) ? 'update' : 'create', path: 'dist/assets/' + rel, from: 'assets/' + rel });
  if (!CHECK_ONLY) {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

/* 4. 清理 dist 里已被删除的旧文件（只动 dist/assets，避免误删） */
const srcSet = new Set(srcFiles);
for (const rel of dstFiles) {
  if (srcSet.has(rel)) continue;
  actions.push({ kind: 'delete', path: 'dist/assets/' + rel });
  if (!CHECK_ONLY) rmSync(join(dstAssets, rel), { force: true });
}

/* 4. 输出 */
const created = actions.filter((a) => a.kind === 'create');
const updated = actions.filter((a) => a.kind === 'update');
const deleted = actions.filter((a) => a.kind === 'delete');
const broken = actions.filter((a) => a.kind === 'missing-source');

for (const item of actions) {
  if (item.kind === 'create') console.log('  新增  ' + item.path);
  else if (item.kind === 'update') console.log('  更新  ' + item.path);
  else if (item.kind === 'delete') console.log('  删除  ' + item.path);
  else console.log('  缺失源文件  ' + item.path);
}

if (broken.length) {
  console.error('\n错误：源文件缺失，无法同步。');
  process.exit(2);
}

if (CHECK_ONLY) {
  if (actions.length) {
    console.error(`\ndist 与源码不一致：${created.length} 个新增、${updated.length} 个变更、${deleted.length} 个多余文件。`);
    console.error('请运行：node scripts/sync-dist.mjs');
    process.exit(1);
  }
  console.log('dist 与源码一致（' + srcFiles.length + ' 个资源 + 2 个页面）。');
  process.exit(0);
}

if (!actions.length) console.log('dist 已是最新，无需改动（' + srcFiles.length + ' 个资源）。');
else console.log(`\n同步完成：新增 ${created.length}、更新 ${updated.length}、删除 ${deleted.length}。`);
