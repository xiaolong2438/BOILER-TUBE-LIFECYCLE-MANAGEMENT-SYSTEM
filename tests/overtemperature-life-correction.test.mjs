import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { D1 } from './fixtures/temperature/d1-adapter.mjs';
import { onRequestPost as syncIplat } from '../functions/api/temperature/sync-iplat.js';
import { onRequestGet as getSummary } from '../functions/api/temperature/summary.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require('../assets/app/assistant-core-v1.js');
const core = require('../assets/app/overtemperature-core-v1.js');
const seed = require('../assets/app/overtemperature-iplat-seed-v1.js');

const NOW_MS = Date.parse('2026-12-12T14:00:00+08:00');
const snap = seed.getSnapshot();

/* 1. iplat_hourly 预置完整基线数据校验与受热面 100% 就近覆盖 */
assert.equal(snap.points.length, 260, '1#/2# 机组应包含 260 个完整汽水温度测点');
assert.equal(snap.configs.filter(c => c.mappingConfirmed).length, 192, '6 组过热器/再热器共 192 个测点应全部建立就近排屏映射');
assert.equal(snap.records.length, 1380, '应包含 2025-07～2026-11 全部 1,380 条真实超温区间');

const psPoint = snap.points.find(p => p.tag === 'DCS1_HAH70CT003');
assert.ok(psPoint, '后屏过热器测点应存在');
const psCfg = snap.configs.find(c => c.pointId === psPoint.id);
assert.equal(psCfg.limitC, 554, '后屏过热器真实 DCS 限值应修正为 554℃');
assert.equal(psPoint.directPos, 16, '后屏 CT003 应识别左数第 16 屏直测位');
assert.ok(snap.points.some(p => p.tag === 'DCS1_HAJ16CT003'), '再热蒸汽温度应使用真实 DCS Tag HAJ16');

const surfaces = [
  ['DGRQ', 112, p => `1G-DGRQ-GQ-1KJ-L${String(p).padStart(3, '0')}-D001-Q`],
  ['DPGRQ', 6, p => `1G-DPGRQ-GQ-L${String(p).padStart(3, '0')}-F001-F001-Q`],
  ['PSGRQ', 21, p => `1G-PSGRQ-GQ-L${String(p).padStart(3, '0')}-F001-Q`],
  ['GGRQ', 32, p => `1G-GGRQ-GQ-L${String(p).padStart(3, '0')}-F001-Q`],
  ['DZRQ', 112, p => `2G-DZRQ-GQ-1KJ-L${String(p).padStart(3, '0')}-D001-Q`],
  ['GZRQ', 64, p => `1G-GZRQ-GQ-L${String(p).padStart(3, '0')}-F001-Q`]
];
for (const [sys, maxP, codeAt] of surfaces) {
  for (let p = 1; p <= maxP; p += 1) {
    const ev = core.summarizeTube(codeAt(p), snap.points, snap.configs, snap.records, { now: NOW_MS });
    assert.notEqual(ev.status, 'unmapped', `${sys} 第 ${p} 排/屏不应失配`);
    assert.ok(ev.points.length >= 1, `${sys} 第 ${p} 排/屏应命中至少 1 个关联壁温测点`);
  }
}

/* 2. 热暴露寿命修正系数：直测排 vs 邻近代表排、换管边界裁剪与双轨修正计算 */
// 1# 机高再第 58 排（DCS1_HAJ15CT003 有 32 条超温记录）：L058 为本排直测，L057 为邻近就近覆盖
const directEv = core.summarizeTube('1G-GZRQ-GQ-L058-F001-Q', snap.points, snap.configs, snap.records, { now: NOW_MS });
const nearEv = core.summarizeTube('1G-GZRQ-GQ-L057-F001-Q', snap.points, snap.configs, snap.records, { now: NOW_MS });
assert.equal(directEv.status, 'available');
assert.equal(nearEv.status, 'available');

const baseMeasured = {
  target: '1G-GZRQ-GQ-L058-F001-Q',
  current: 4.2,
  threshold: 3.5,
  rateValue: 0.1,
  rate: '0.100 mm/y',
  rul: 56000,
  rulText: '56,000',
  thresholdYear: '2033.0',
  p50ThresholdYear: '2033.0',
  reliable: true,
  priorBased: false,
  status: '正常',
  compositeRisk: '正常',
  compositeScore: 1,
  replacementWarning: { level: 'normal', label: '高于理论厚度下限', margin: 0.7 },
  compositeSignals: { riskAdditions: 0, pendingFindings: [] },
  history: [{ year: 2022, val: 4.6, dateStr: '2022-04-10' }, { year: 2026, val: 4.2, dateStr: '2026-04-10' }],
  prediction: [
    { year: 2027, val: 4.1, low: 4.0, high: 4.2, baseline: 4.1, accelerated: 4.065 },
    { year: 2028, val: 4.0, low: 3.88, high: 4.12, baseline: 4.0, accelerated: 3.93 }
  ],
  twoYear: { basis: 'measured', wallLow: 3.93, wallHigh: 4.0, wallMid: 3.965, margin: 0.43, touchesThreshold: false, certainlyBelow: false },
  report: '几何基线报告'
};

const directCorr = core.computeThermalCorrection(directEv, baseMeasured);
const nearCorr = core.computeThermalCorrection(nearEv, { ...baseMeasured, target: '1G-GZRQ-GQ-L057-F001-Q' });
assert.equal(directCorr.hasOvertemp, true);
assert.ok(directCorr.factor > 1 && directCorr.factor <= 1.65, '修正系数必须在 (1, 1.65] 物理有界区间内');
assert.ok(directCorr.factor > nearCorr.factor, '直测排修正系数应高于邻近代表排');
assert.equal(directCorr.couplingLabel, '本排直测');
assert.equal(nearCorr.couplingLabel, '邻近排就近代表');
assert.ok(directCorr.adjustedRateValue > baseMeasured.rateValue, '超温修正减薄速率应高于几何基线速率');
assert.ok(directCorr.adjustedRulHours < baseMeasured.rul, '超温修正剩余寿命小时应短于几何基线');
assert.ok(parseFloat(directCorr.adjustedThresholdYear) < parseFloat(baseMeasured.thresholdYear), '超温修正触阈年份应早于几何基线');
assert.ok(directCorr.adjustedTwoYear.wallHigh < baseMeasured.twoYear.wallHigh, '两年后修正壁厚应低于基线');
assert.equal(directCorr.adjustedPrediction.length, baseMeasured.prediction.length);

// 换管日裁剪：若该管在 2026-12-01 刚换过新管，此后无超温，则当前管修正系数应回到 1.000
const postReplaceEv = core.summarizeTube('1G-GZRQ-GQ-L058-F001-Q', snap.points, snap.configs, snap.records, {
  installedAt: Date.parse('2026-12-01T00:00:00+08:00'),
  now: NOW_MS
});
const postReplaceCorr = core.computeThermalCorrection(postReplaceEv, baseMeasured);
assert.equal(postReplaceCorr.hasOvertemp, false);
assert.equal(postReplaceCorr.factor, 1, '换管后无超温记录时修正系数应为 1.000');
assert.ok(postReplaceCorr.areaHours > 0, '仍应保留区域历史累计小时供参考');

// 单测点行业先验模式同样支持超温双轨修正
const priorBase = {
  ...baseMeasured,
  rate: '0.08~0.20 mm/y（行业先验）',
  rateValue: 0.14,
  rul: null,
  rulText: '先验区间',
  reliable: false,
  priorBased: true,
  history: [{ year: 2026, val: 4.2, dateStr: '2026-04-10' }]
};
const priorCorr = core.computeThermalCorrection(directEv, priorBase);
assert.equal(priorCorr.forecastAvailable, true);
assert.equal(priorCorr.priorBased, true);
assert.match(priorCorr.adjustedRateText, /超温修正先验/);
assert.ok(priorCorr.adjustedRateValue > priorBase.rateValue);

/* 3. BTTemperatureEvidence 双轨挂载不变式与预置基线离线回退 */
{
  const evidenceSrc = readFileSync(resolve(root, 'assets/app/overtemperature-evidence-v1.js'), 'utf8');
  let renderedWith = null;
  const ctx = vm.createContext({
    console, Date, Map, Promise, URLSearchParams, AbortController, setTimeout, clearTimeout, queueMicrotask,
    BTOvertemperatureCore: core,
    BTOvertemperature: {
      async request() { const e = new Error('无法连接共享服务'); e.status = 0; throw e; },
      queryTubeEvidenceFromSeed(code, installedAt) {
        return {
          serverTime: NOW_MS,
          fromSeed: true,
          tubeEvidence: core.summarizeTube(code, snap.points, snap.configs, snap.records, { installedAt: installedAt ?? undefined, now: NOW_MS })
        };
      }
    },
    renderThermalLifeCorrection(d) { renderedWith = d; },
    document: { addEventListener() {}, querySelectorAll() { return []; }, getElementById() { return { textContent: '' }; } },
    addEventListener() {},
    userDB: { replacements: [] }
  });
  ctx.window = ctx;
  vm.runInContext(evidenceSrc, ctx);
  const sample = JSON.parse(JSON.stringify(baseMeasured));
  ctx.__activeTubeAnalysis = sample;
  const baselineSnapshot = JSON.stringify([sample.rateValue, sample.rul, sample.thresholdYear, sample.prediction]);
  await ctx.BTTemperatureEvidence.attachAnalysis(sample);
  assert.equal(JSON.stringify([sample.rateValue, sample.rul, sample.thresholdYear, sample.prediction]), baselineSnapshot, '原几何基线字段必须保持不变');
  assert.ok(sample.thermalCorrection?.hasOvertemp, '离线回退预置基线后应计算出超温修正结果');
  assert.equal(renderedWith, sample, '应触发前端双轨修正视图与曲线重绘');
  assert.match(sample.report, /【超温热暴露寿命预测修正（双轨对照）】/);
}

/* 4. 服务端 /api/temperature/sync-iplat 批量同步与幂等验证 */
{
  const tmp = mkdtempSync(resolve(tmpdir(), 'bt-iplat-sync-test-'));
  const db = new D1(resolve(tmp, 'test.sqlite'));
  try {
    db.sql.exec(readFileSync(resolve(root, 'migrations/0001_init.sql'), 'utf8'));
    db.sql.exec(readFileSync(resolve(root, 'migrations/0002_temperature.sql'), 'utf8'));
    db.sql.prepare('INSERT INTO users(username,role,password_hash,salt,iterations) VALUES (?,?,?,?,?)').run('sync-tester', 'admin', 'h', 's', 1);
    db.sql.prepare('INSERT INTO sessions(token,username,expires_at) VALUES (?,?,?)').run('tok-sync', 'sync-tester', '2099-01-01 00:00:00');
    const headers = { Cookie: 'bt_session=tok-sync', 'Content-Type': 'application/json' };

    const firstRes = await syncIplat({
      env: { DB: db },
      request: new Request('http://127.0.0.1/api/temperature/sync-iplat', {
        method: 'POST', headers, body: JSON.stringify({ requestId: 'req-sync-1' })
      })
    });
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.createdPoints, 260);
    assert.equal(firstBody.createdRecords, 1380);

    // 第二次执行应完全幂等跳过，不重复创建或累加
    const secondRes = await syncIplat({
      env: { DB: db },
      request: new Request('http://127.0.0.1/api/temperature/sync-iplat', {
        method: 'POST', headers, body: JSON.stringify({ requestId: 'req-sync-2' })
      })
    });
    assert.equal(secondRes.status, 200);
    const secondBody = await secondRes.json();
    assert.equal(secondBody.createdPoints, 0);
    assert.equal(secondBody.createdRecords, 0);
    assert.equal(secondBody.skippedRecords, 1380);

    // 同步后从 /api/temperature/summary 查询具体炉管超温证据
    const sumRes = await getSummary({
      env: { DB: db },
      request: new Request('http://127.0.0.1/api/temperature/summary?tubeCode=2G-DPGRQ-GQ-L002-F001-F001-Q', {
        method: 'GET', headers: { Cookie: 'bt_session=tok-sync' }
      })
    });
    assert.equal(sumRes.status, 200);
    const sumBody = await sumRes.json();
    assert.equal(sumBody.tubeEvidence.status, 'available');
    assert.ok(sumBody.tubeEvidence.summary.durationMs > 0);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

/* 5. HTML 与主应用双轨接线契约 */
const html = readFileSync(resolve(root, '炉管全生命周期管理系统.html'), 'utf8');
const appJs = readFileSync(resolve(root, 'assets/app/app-v7.9.js'), 'utf8');
const otUi = readFileSync(resolve(root, 'assets/app/overtemperature-v1.js'), 'utf8');
assert.match(html, /id="ai-thermal-correction"/);
assert.match(html, /超温修正预测轨/);
assert.match(appJs, /function renderThermalLifeCorrection\(data/);
assert.match(appJs, /超温修正触阈/);
assert.match(otUi, /function renderPointCumulativeOverview\(rows\)/);
assert.match(otUi, /各测点累计超温与炉管寿命修正总览/);

console.log('ok - iplat_hourly full dataset sync, 100% surface coverage, D1 idempotent sync, and dual-track thermal life correction');
