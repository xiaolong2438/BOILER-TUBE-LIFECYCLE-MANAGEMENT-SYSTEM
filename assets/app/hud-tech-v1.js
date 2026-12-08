/* ==========================================================================
   BOILER-TUBE LCMS · HUD TECH 装饰增强层  v1
   --------------------------------------------------------------------------
   只在 html[data-theme="hud"] 时激活，其它主题下完全空转（零 DOM、零 rAF）。
   职责（全部是"加法"，不改动业务 DOM 结构、不接管任何既有渲染函数）：
     1. 注入固定装饰层：粒子连线画布、扫描光带、视口四角框
     2. 给面板补四角刻度（.hud-cn）与表头编号（.hud-no）
     3. 驾驶舱关键读数变更时做一次性高亮（只加装饰，不改写文本）
   设计约束：
     · 幂等 —— 重复调用不会重复注入
     · 可中断 —— 切走主题立即暂停 rAF / 断开观察器 / 移除装饰
     · 尊重 prefers-reduced-motion —— 直接跳过一切动画
     · 无网络、无存储写入、无全局命名污染（只挂 window.BTHud）
   ========================================================================== */
(function () {
  'use strict';

  var THEME = 'hud';
  var root = document.documentElement;
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  var state = {
    active: false,
    built: false,
    canvas: null,
    ctx: null,
    scan: null,
    frame: null,
    rafId: 0,
    particles: [],
    observer: null,
    resumeTimer: 0
  };

  /* ---------------- 通用工具 ---------------- */
  function isHud() {
    return root.dataset.theme === THEME;
  }

  function el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function once(fn) {
    var done = false;
    return function () {
      if (done) return;
      done = true;
      return fn.apply(this, arguments);
    };
  }

  /* ---------------- 1. 固定装饰层 ---------------- */
  function buildDecor() {
    if (state.built) return;

    /* 粒子连线画布：铺满视口、置于内容之下 */
    state.canvas = el('canvas', 'hud-particles');
    state.canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(state.canvas);
    state.ctx = state.canvas.getContext('2d');

    /* 扫描光带：位置与动画由 CSS 负责，这里只提供节点 */
    state.scan = el('div', 'hud-scan');
    state.scan.setAttribute('aria-hidden', 'true');
    document.body.appendChild(state.scan);

    /* 视口四角框：四个 <i> 由 CSS 定位 */
    state.frame = el('div', 'hud-frame');
    state.frame.setAttribute('aria-hidden', 'true');
    for (var i = 0; i < 4; i += 1) state.frame.appendChild(el('i'));
    document.body.appendChild(state.frame);

    state.built = true;
    resizeCanvas();
  }

  function removeDecor() {
    if (!state.built) return;
    [state.canvas, state.scan, state.frame].forEach(function (node) {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    });
    state.canvas = state.ctx = state.scan = state.frame = null;
    state.particles.length = 0;
    state.built = false;
  }

  function resizeCanvas() {
    if (!state.canvas) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = window.innerWidth;
    var h = window.innerHeight;
    state.canvas.width = Math.round(w * dpr);
    state.canvas.height = Math.round(h * dpr);
    state.canvas.style.width = w + 'px';
    state.canvas.style.height = h + 'px';
    if (state.ctx) state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    seedParticles(w, h);
  }

  /* 粒子密度按面积收敛：1080p 约 64 个，避免小屏/大屏都过密 */
  function seedParticles(w, h) {
    var target = Math.max(28, Math.min(84, Math.round((w * h) / 31000)));
    var list = [];
    for (var i = 0; i < target; i += 1) {
      list.push({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 0.24,
        vy: (Math.random() - 0.5) * 0.24,
        r: Math.random() * 1.3 + 0.6,
        a: Math.random() * 0.35 + 0.25
      });
    }
    state.particles = list;
  }

  var LINK_DIST = 152;
  var LINK_DIST_SQ = LINK_DIST * LINK_DIST;

  function drawFrame() {
    state.rafId = 0;
    if (!state.active || !state.ctx) return;

    var ctx = state.ctx;
    var w = window.innerWidth;
    var h = window.innerHeight;
    var particles = state.particles;

    ctx.clearRect(0, 0, w, h);

    /* 连线先画，点压在上面 */
    for (var i = 0; i < particles.length; i += 1) {
      var p = particles[i];
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < -20) p.x = w + 20;
      else if (p.x > w + 20) p.x = -20;
      if (p.y < -20) p.y = h + 20;
      else if (p.y > h + 20) p.y = -20;

      for (var j = i + 1; j < particles.length; j += 1) {
        var q = particles[j];
        var dx = p.x - q.x;
        var dy = p.y - q.y;
        var d2 = dx * dx + dy * dy;
        if (d2 > LINK_DIST_SQ) continue;
        var alpha = (1 - d2 / LINK_DIST_SQ) * 0.16;
        ctx.strokeStyle = 'rgba(47, 243, 224, ' + alpha.toFixed(3) + ')';
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(q.x, q.y);
        ctx.stroke();
      }
    }

    for (var k = 0; k < particles.length; k += 1) {
      var dot = particles[k];
      ctx.fillStyle = 'rgba(123, 255, 242, ' + dot.a.toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2);
      ctx.fill();
    }

    state.rafId = window.requestAnimationFrame(drawFrame);
  }

  function startParticles() {
    if (state.rafId || reduceMotion.matches) return;
    if (!state.ctx) return;
    state.rafId = window.requestAnimationFrame(drawFrame);
  }

  function stopParticles() {
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }

  /* ---------------- 2. 面板四角刻度 + 表头编号 ---------------- */
  var PANEL_SELECTORS = [
    '.dashboard-command-center .command-column',
    '.dashboard-command-center .command-core',
    '.dashboard-status-band',
    'main .card'
  ];

  function panelNodes() {
    var found = [];
    PANEL_SELECTORS.forEach(function (selector) {
      var list = document.querySelectorAll(selector);
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].classList.contains('hud-panel')) continue;
        found.push(list[i]);
      }
    });
    return found;
  }

  function decoratePanels() {
    panelNodes().forEach(function (panel) {
      panel.classList.add('hud-panel');
      ['tl', 'tr', 'bl', 'br'].forEach(function (pos) {
        var corner = el('i', 'hud-cn ' + pos);
        corner.setAttribute('aria-hidden', 'true');
        panel.appendChild(corner);
      });
    });
    numberPanelHeads();
    if (state.observer) observeTargets();
  }

  /* 撤销装饰：切回其它主题时把注入的节点与标记一并清理 */
  function undecoratePanels() {
    var panels = document.querySelectorAll('.hud-panel');
    for (var i = 0; i < panels.length; i += 1) {
      panels[i].classList.remove('hud-panel');
      var corners = panels[i].querySelectorAll('.hud-cn');
      for (var c = 0; c < corners.length; c += 1) corners[c].remove();
    }
    var chips = document.querySelectorAll('.hud-no');
    for (var n = 0; n < chips.length; n += 1) chips[n].remove();
    var counters = document.querySelectorAll(COUNTER_SELECTOR);
    for (var k = 0; k < counters.length; k += 1) {
      counters[k]._hudWatched = false;
      counters[k].classList.remove('hud-flash');
    }
  }

  /* 表头编号：同一视图内按 DOM 顺序编号 01、02…（只加一次） */
  function numberPanelHeads() {
    var views = document.querySelectorAll('section.view');
    for (var v = 0; v < views.length; v += 1) {
      var heads = views[v].querySelectorAll('.card-title, .command-section-title > span:first-child, .section-title h2');
      var seq = 0;
      for (var i = 0; i < heads.length; i += 1) {
        var head = heads[i];
        if (head.tagName === 'H2') continue; /* 视图大标题不加序号，保持层级 */
        if (head.querySelector('.hud-no')) {
          seq += 1;
          continue;
        }
        seq += 1;
        var chip = el('b', 'hud-no');
        chip.textContent = seq < 10 ? '0' + seq : String(seq);
        head.insertBefore(chip, head.firstChild);
      }
    }
  }

  /* ---------------- 3. 读数变更高亮（只加装饰，绝不改写文本） ----------------
     业务代码（app-v7.9.js 的 renderDashboardHealthCore / animateCounters）持有这些
     节点的文本所有权，并且自己就在做数字动画。HUD 层如果也去写 textContent，
     两套 rAF 会互相覆盖，读数会停在插值中间态（曾出现 1% / -1% / 0%）。
     所以这里只做一件事：值变了就闪一下光晕，文本始终由业务代码决定。 */
  var COUNTER_SELECTOR = [
    '.dashboard-status-item strong',
    '.command-metric .value',
    '#dashboard-overall-health'
  ].join(',');

  function flash(node) {
    node.classList.remove('hud-flash');
    /* 强制回流，保证同一节点连续变更时动画能重播 */
    void node.offsetWidth;
    node.classList.add('hud-flash');
    window.setTimeout(function () {
      node.classList.remove('hud-flash');
    }, 900);
  }

  /* 只观察会被业务代码改写的读数节点：值变了就闪一下，别让整页 DOM 变化都触发 */
  function observeTargets() {
    var nodes = document.querySelectorAll(COUNTER_SELECTOR);
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i]._hudWatched) continue;
      nodes[i]._hudWatched = true;
      state.observer.observe(nodes[i], { characterData: true, childList: true, subtree: true });
    }
  }

  function startObserver() {
    if (state.observer) return;
    state.observer = new MutationObserver(function (records) {
      if (!state.active) return;
      if (reduceMotion.matches) return;
      var seen = [];
      records.forEach(function (record) {
        var node = record.target.nodeType === 1 ? record.target : record.target.parentNode;
        if (!node || seen.indexOf(node) !== -1) return;
        seen.push(node);
        if (node.classList.contains('hud-flash')) return;
        flash(node);
      });
    });
    observeTargets();
  }

  function stopObserver() {
    if (!state.observer) return;
    state.observer.disconnect();
    state.observer = null;
  }

  /* ---------------- 4. 生命周期 ---------------- */
  function activate() {
    if (state.active) return;
    state.active = true;
    buildDecor();
    decoratePanels();
    startParticles();
    if (!reduceMotion.matches) startObserver();
  }

  function deactivate() {
    if (!state.active) return;
    state.active = false;
    stopParticles();
    stopObserver();
    undecoratePanels();
    removeDecor();
  }

  function apply() {
    if (isHud()) activate();
    else deactivate();
  }

  /* 视图切换 / 数据重渲染后补装饰（轻量、幂等） */
  var syncLater = once(function () {
    window.setTimeout(function () {
      if (state.active) decoratePanels();
    }, 60);
  });

  function onThemeChange() {
    apply();
  }

  window.addEventListener('resize', function () {
    if (!state.active) return;
    resizeCanvas();
    if (!state.rafId) startParticles();
  });

  document.addEventListener('blcms:themechange', onThemeChange);

  /* 视图切换：DOM 变化后补一次装饰 */
  document.addEventListener('click', function (event) {
    if (!state.active) return;
    var target = event.target;
    if (target && target.closest && target.closest('[data-view], .nav-btn')) syncLater();
  }, true);

  /* 首屏与延迟脚本两种加载时序都覆盖 */
  apply();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  }

  /* 系统降低动效偏好变化时即时响应 */
  if (reduceMotion.addEventListener) {
    reduceMotion.addEventListener('change', function () {
      if (!state.active) return;
      if (reduceMotion.matches) {
        stopParticles();
        stopObserver();
      } else {
        startParticles();
        startObserver();
      }
    });
  }

  window.BTHud = {
    refresh: function () {
      if (state.active) decoratePanels();
      return state.active;
    },
    isActive: function () {
      return state.active;
    }
  };
})();
