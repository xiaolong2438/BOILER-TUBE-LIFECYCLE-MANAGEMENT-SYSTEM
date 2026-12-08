import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const code = '1G-SLB-WB-F000-R003-Q';
function harness(events = []) {
  const storage = new Map([['boiler_user_db', JSON.stringify({ events, replacements: [] })], ['blcms-demo-data', 'off']]);
  const ctx = vm.createContext({
    console, URLSearchParams,
    window: {}, location: { protocol: 'file:', hash: '', search: '' },
    document: { getElementById: id => id === 'clock' ? {} : null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    alert() {}, confirm: () => true
  });
  vm.runInContext(app.slice(0, app.indexOf('// ========== INIT ==========')), ctx);
  return ctx;
}
const record = (desc, extra = {}) => ({ code, date: '2026-01-15', type: '金相/无损检测', desc, ...extra });
const confirmed = signals => signals.riskFindings?.filter(finding => finding.assertion === 'confirmed') || [];
async function check(name, body) { await body(); console.log('ok - ' + name); }

await check('negative and uncertain observations never become confirmed damage', () => {
  for (const desc of [
    '未发现裂纹', '未见裂纹、蠕变和脱碳', '裂纹未见，组织正常', '无明显球化或过热',
    '不存在裂纹和氧化皮', '疑似裂纹，待复检确认', '不能排除晶界裂纹', '裂纹有无尚待确认',
    '未证实存在裂纹', '裂纹检查，建议复查', '发现裂纹？', '可能发现裂纹', '建议检查是否存在裂纹'
  ]) {
    const h = harness([record(desc)]);
    const signals = h.collectAICompositeSignals(code);
    assert.equal(signals.riskAdditions, 0, desc + ' must not add confirmed risk');
    assert.equal(confirmed(signals).length, 0, desc);
  }
});

await check('a conflicting result from the same source stays pending rather than being silently counted', () => {
  const h = harness([
    record('发现裂纹', { sourceId: 'synthetic-report!conflict' }),
    record('未发现裂纹', { sourceId: 'synthetic-report!conflict' })
  ]);
  const signals = h.collectAICompositeSignals(code);
  assert.equal(signals.riskAdditions, 0);
  assert.equal(confirmed(signals).length, 0);
  assert.ok(signals.pendingFindings.some(finding => finding.conflict));
});

await check('mixed clauses keep each finding and its own assertion', () => {
  const h = harness([record('未发现裂纹和蠕变，但发现局部脱碳；疑似球化，待复核')]);
  const signals = h.collectAICompositeSignals(code);
  assert.deepEqual(Array.from(confirmed(signals), finding => finding.keyword), ['脱碳']);
  assert.ok(signals.riskFindings.some(finding => finding.keyword === '裂纹' && finding.assertion === 'negated'));
  assert.ok(signals.riskFindings.some(finding => finding.keyword === '球化' && finding.assertion === 'uncertain'));
  assert.ok(signals.riskAdditions > 0, 'a confirmed positive must remain visible beside negated findings');
});

await check('normal inspections and repeated thickness observations do not inflate risk', () => {
  const base = harness([]).collectAICompositeSignals(code, []);
  const samples = Array.from({ length: 20 }, (_, index) => record('测厚合格，组织正常', {
    type: '测厚', date: `2026-01-${String(index + 1).padStart(2, '0')}`, thickness: '7.5'
  }));
  const h = harness(samples);
  const signals = h.collectAICompositeSignals(code, h.extractThicknessData(code, { includeSystem: false }));
  assert.equal(signals.riskAdditions, base.riskAdditions, 'more measurements are evidence, not damage');
});

await check('the same confirmed source is not counted once as metallography and again as inspection', () => {
  const source = record('发现晶界裂纹，检测结果不合格', { sourceId: 'synthetic-report!R1', thickness: '7.5' });
  const single = harness([source]).collectAICompositeSignals(code, [{ year: 2025, val: 7.5 }, { year: 2026, val: 7.4 }]);
  const duplicate = harness([source, { ...source, ts: 99 }]).collectAICompositeSignals(code);
  assert.equal(single.riskAdditions, 2, 'use the existing maximum text signal weight once');
  assert.equal(duplicate.riskAdditions, single.riskAdditions, 'duplicate source must not inflate risk');
  assert.equal(new Set(confirmed(duplicate).map(finding => finding.sourceKey)).size, 1);
  const report = harness([]).buildCompositeAIReport({ status: '正常' }, duplicate);
  assert.match(report.report, /筛查|复核/);
  assert.match(report.report, /不.*重复|最高/);
});

await check('uncertain text is explicit in the report and never silently reported as normal', () => {
  const h = harness([record('疑似裂纹，待复检确认')]);
  const signals = h.collectAICompositeSignals(code);
  const report = h.buildCompositeAIReport({ status: '正常' }, signals);
  assert.equal(signals.riskAdditions, 0);
  assert.match(report.report, /待核实|待复核/);
  assert.notEqual(report.compositeRisk, '正常');
});

await check('dashboard descriptions reuse assertions rather than displaying denied defects as alarms', () => {
  const h = harness([record('未发现裂纹、蠕变和泄漏；组织无异常')]);
  const warnings = h.collectDashboardWarnings({ limit: 100 });
  assert.ok(warnings.every(item => item.level === 'INFO'), 'negative findings cannot become danger or confirmed warning');
  assert.doesNotMatch(h.shortEventResult(record('未发现裂纹')), /^管子裂纹$/);
  const mixed = harness([record('未见裂纹，但发现泄漏')]).collectDashboardWarnings({ limit: 100 });
  assert.ok(mixed.some(item => item.level === 'HIGH' && item.short.includes('泄漏')), 'a confirmed mixed-clause finding still alarms');
  assert.ok(mixed.every(item => !item.short.includes('管子裂纹')), 'negative keyword cannot replace the actual finding');
  const pending = harness([record('疑似泄漏，待复检确认')]).collectDashboardWarnings({ limit: 100 });
  assert.ok(pending.some(item => item.reviewRequired && /待核实/.test(item.short)), 'uncertainty must be visible in the dashboard');
  assert.ok(pending.every(item => item.level !== 'HIGH'), 'an uncertain finding cannot be labelled confirmed danger');
});

await check('a negative description cannot cancel a real measured thickness warning', () => {
  const h = harness([record('未发现裂纹，未见异常', {
    type: '测厚', thickness: '6.4', spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight'
  })]);
  const warnings = h.collectDashboardWarnings({ limit: 100 });
  assert.ok(warnings.some(item => item.level === 'HIGH' && item.source === '材料库理论厚度判定'));
});

await check('result-only findings drive the same dashboard level and summary with one parse per event', () => {
  const rows = [
    record('', { ts: 1, type: '无损检测', result: '发现泄漏' }),
    record('', { ts: 2, type: '检验', result: '未见裂纹，但发现泄漏' }),
    record('', { ts: 3, type: '检验', result: '未发现裂纹和泄漏' })
  ];
  const h = harness(rows);
  const original = h.classifyInspectionFindings;
  let parses = 0;
  h.classifyInspectionFindings = (...args) => { parses++; return original(...args); };
  const warnings = h.collectDashboardWarnings({ limit: 100 });
  for (const ts of [1, 2]) {
    const item = warnings.find(warning => warning.ts === ts);
    assert.equal(item?.level, 'HIGH', 'result-only confirmed finding must not disappear');
    assert.match(item.short, /泄漏/);
    assert.doesNotMatch(item.short, /管子裂纹/);
    assert.match(item.text, /泄漏/, 'full detail retains the source result too');
  }
  assert.equal(warnings.find(warning => warning.ts === 3)?.level, 'INFO');
  assert.equal(parses, rows.length, 'local warnings parse each event once and reuse that exact findings array');
  h.collectDashboardWarnings({ limit: 100 });
  assert.equal(parses, rows.length, 'cached warnings do not reparse');
});

await check('warning helpers accept pre-parsed findings while preserving their standalone calls', () => {
  const h = harness([]);
  const event = record('', { result: '未见裂纹，但发现泄漏' });
  const parsed = h.classifyInspectionFindings(event);
  const original = h.classifyInspectionFindings;
  h.classifyInspectionFindings = () => { throw new Error('unexpected second parse'); };
  assert.equal(h.classifyWarningLevel('', '', parsed), 'HIGH');
  assert.match(h.shortEventResult(event, parsed), /泄漏/);
  h.classifyInspectionFindings = original;
  assert.equal(h.classifyWarningLevel('发现泄漏'), 'HIGH');
  assert.match(h.shortEventResult(event), /泄漏/);
});

await check('days in the same month remain distinct with actual elapsed time', () => {
  const h = harness([
    record('测厚', { date: '2026-01-01', thickness: '7.5' }),
    record('测厚', { date: '2026-01-02', thickness: '7.4' }),
    record('测厚', { date: '2026-01-31', thickness: '7.3' })
  ]);
  const points = h.extractThicknessData(code, { includeSystem: false });
  assert.equal(points.length, 3, 'different days cannot collapse into a single month');
  assert.ok(points[1].year > points[0].year);
  assert.ok(Math.abs((points[1].year - points[0].year) * 365 - 1) < 1e-8, 'one-day span must not round away');
  assert.equal(points[2].observedAt - points[0].observedAt, 30 * 86400000);
  const fit = h.robustTheilSenModel(points.slice(0, 2));
  assert.ok(fit.slope < -30, 'a real one-day interval must not be discarded by a month-scale cutoff');
});

await check('same-day measurements use the minimum without mutating or deleting their source events', () => {
  const originals = [
    record('测点A', { thickness: '7.5', sourceId: 'synthetic!A' }),
    record('测点B', { thickness: '7.1', sourceId: 'synthetic!B' })
  ];
  const h = harness(originals);
  const before = vm.runInContext('JSON.stringify(userDB.events)', h);
  const points = h.extractThicknessData(code, { includeSystem: false });
  assert.equal(points.length, 1);
  assert.equal(points[0].val, 7.1);
  assert.equal(points[0].observationCount, 2);
  assert.equal(points[0].aggregation, 'daily-minimum');
  assert.match(points[0].source, /同日.*最小/);
  assert.equal(points[0].observations.length, 2);
  assert.equal(vm.runInContext('JSON.stringify(userDB.events)', h), before);
});

await check('year/month precision and impossible dates never invent full-date trend points', () => {
  const h = harness([
    record('精度为年', { date: '2024-01-01', datePrecision: '年', thickness: '7.1' }),
    record('精度为月', { date: '2024-02-01', datePrecision: '月', thickness: '7.1' }),
    record('只有年', { date: '2024', thickness: '7.1' }),
    record('只有月', { date: '2024-02', thickness: '7.1' }),
    record('不存在的日期', { date: '2026-02-30', thickness: '7.1' }),
    record('有效闰日', { date: '2024-02-29', datePrecision: '日', thickness: '7.1' })
  ]);
  const points = h.extractThicknessData(code, { includeSystem: false });
  assert.equal(points.length, 1);
  assert.equal(points[0].dateStr, '2024-02-29');
  assert.equal(h.isExactInspectionDate('2026-02-30'), false);
});

console.log('ok - evidence assertions, nonduplicating risk and exact daily observations');
