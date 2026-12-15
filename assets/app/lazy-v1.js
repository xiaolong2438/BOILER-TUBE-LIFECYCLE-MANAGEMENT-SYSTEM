/* ============================================================
 * 模块懒加载器（首屏瘦身）
 * ------------------------------------------------------------
 * 首屏只保留核心模块；AI 助手、超温分析与导入解析均按需加载，
 * SheetJS（Excel）与 pdf.js（PDF 识别）两个 CDN 库推迟到首次使用时加载。
 *
 * 挂载：window.BTLazy
 *   BTLazy.ensure(group)      按组加载，返回 Promise（同一组只加载一次，失败可重试）
 *   BTLazy.idle()             兼容旧调用；不安排后台网络预载
 *   BTLazy.onReady(group, fn) 组就绪后回调；已就绪则下一个微任务立即回调
 *   BTLazy.loadScript(src)    注入并缓存单个脚本
 *   BTLazy.notify(message)    统一错误提示（有 showToast 用 toast，否则打日志）
 *
 * 顺序约束（勿调整）：
 *   - overtemperature-core-v1.js 加载时校验 BTAssistantCore 已存在，会抛错，
 *     因此 assistant-core 必须排在其前面；
 *   - assistant-v1.js 是接线层，最后加载以完成助手挂载；
 *   - 显式请求后并行预载同组脚本，仍按数组顺序逐个执行。
 * ============================================================ */
(function (global) {
  'use strict';

  const XLSX_CDN = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
  const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';

  const GROUPS = {
    assistant: [
      'assets/app/assistant-core-v1.js',
      'assets/app/assistant-analysis-v1.js',
      'assets/app/assistant-docs-v1.js',
      'assets/app/assistant-attachments-v1.js',
      'assets/app/assistant-ui-v1.js',
      'assets/app/assistant-v1.js'
    ],
    overtemperature: [
      'assets/app/assistant-core-v1.js',
      'assets/app/overtemperature-core-v1.js',
      'assets/app/overtemperature-iplat-seed-v1.js',
      'assets/app/overtemperature-v1.js',
      'assets/app/overtemperature-evidence-v1.js'
    ],
    'overtemperature-import': [
      'assets/app/assistant-core-v1.js',
      'assets/app/overtemperature-core-v1.js',
      'assets/app/overtemperature-import-v1.js'
    ],
    xlsx: [XLSX_CDN],
    pdf: [PDFJS_CDN]
  };

  const scriptPromises = new Map();   // src -> Promise
  const groupPromises = new Map();    // group -> Promise
  const finishedGroups = new Set();
  const readyCallbacks = new Map();   // group -> [fn]

  function notify(message) {
    if (typeof global.showToast === 'function') {
      global.showToast(message, 'error', 6000);
      return;
    }
    console.warn('[懒加载] ' + message);
  }

  const preloaded = new Set();
  const eagerCore = src => src === 'assets/app/assistant-core-v1.js' && typeof global.BTAssistantCore?.canonicalTubeCode === 'function';

  function scriptUrl(src) {
    const ver = global.__BT_ASSET_V__?.[src];
    return ver && !src.includes('?') ? src + '?v=' + ver : src;
  }

  function preloadDependencies(list) {
    // 仅提示浏览器下载，执行和失败重试仍由 loadScript 控制。离线文件直接按顺序加载。
    if (list.length < 2 || global.location?.protocol === 'file:' || !global.document?.head) return;
    const pending = list.filter(src => !eagerCore(src) && !scriptPromises.has(src));
    for (const src of pending.slice(1)) {
      if (preloaded.has(src)) continue;
      try {
        const link = global.document.createElement('link');
        if (!link.relList?.supports?.('preload')) return;
        link.rel = 'preload';
        link.as = 'script';
        link.href = scriptUrl(src);
        global.document.head.appendChild(link);
        preloaded.add(src);
      } catch (_) { return; } // 预载不可用不影响脚本注入。
    }
  }

  function loadScript(src) {
    if (eagerCore(src)) return Promise.resolve(src);
    const cached = scriptPromises.get(src);
    if (cached) return cached;
    const promise = new Promise((resolve, reject) => {
      const el = global.document.createElement('script');
      el.src = scriptUrl(src);
      el.async = true;
      el.onload = () => resolve(src);
      el.onerror = () => {
        scriptPromises.delete(src); // 网络恢复后允许重试
        reject(new Error('模块加载失败：' + src));
      };
      (global.document.head || global.document.body || global.document.documentElement).appendChild(el);
    });
    scriptPromises.set(src, promise);
    return promise;
  }

  function loadInOrder(list) {
    preloadDependencies(list);
    return list.reduce((chain, src) => chain.then(() => loadScript(src)), Promise.resolve());
  }

  function fireReady(group) {
    finishedGroups.add(group);
    const callbacks = readyCallbacks.get(group);
    if (!callbacks) return;
    readyCallbacks.delete(group);
    callbacks.forEach((fn) => {
      Promise.resolve().then(fn).catch((err) => console.warn('[懒加载] 就绪回调失败：', err));
    });
  }

  function ensure(group) {
    const list = GROUPS[group];
    if (!list) return Promise.reject(new Error('未知模块组：' + group));
    const cached = groupPromises.get(group);
    if (cached) return cached;
    const promise = loadInOrder(list).then(() => {
      fireReady(group);
      return group;
    }, (err) => {
      groupPromises.delete(group); // 失败不缓存，调用方可重试
      throw err;
    });
    groupPromises.set(group, promise);
    return promise;
  }

  function onReady(group, fn) {
    if (typeof fn !== 'function') return;
    if (finishedGroups.has(group)) {
      Promise.resolve().then(fn).catch((err) => console.warn('[懒加载] 就绪回调失败：', err));
      return;
    }
    if (!readyCallbacks.has(group)) readyCallbacks.set(group, []);
    readyCallbacks.get(group).push(fn);
  }

  function isReady(group) {
    return finishedGroups.has(group);
  }

  /* 保留旧入口以兼容已缓存的主应用；只有显式 ensure 才会拉取模块。 */
  function idle() {}

  global.BTLazy = {
    GROUPS: GROUPS,
    XLSX_CDN: XLSX_CDN,
    PDFJS_CDN: PDFJS_CDN,
    loadScript: loadScript,
    ensure: ensure,
    onReady: onReady,
    isReady: isReady,
    idle: idle,
    notify: notify
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = global.BTLazy;
})(typeof window !== 'undefined' ? window : globalThis);
