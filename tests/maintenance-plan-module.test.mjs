import vm from 'node:vm';
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// v6.7 起样式与脚本拆分为外部文件，改为合并检索 HTML + JS + CSS
const readFileOrEmpty = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const html = [
  readFileOrEmpty(resolve(here, "../\u7089\u7ba1\u5168\u751f\u547d\u5468\u671f\u7ba1\u7406\u7cfb\u7edf.html")),
  readFileOrEmpty(resolve(here, "../assets/app/app-v7.9.js")),
  readFileOrEmpty(resolve(here, "../assets/app/app-v8.0.css"))
].join("\n");
const matrixStart = html.indexOf("const matrix = [");
const matrixEnd = html.indexOf("\nconst CODE_SYSTEMS", matrixStart);
assert.ok(matrixStart > -1 && matrixEnd > matrixStart, "full inventory matrix should be found");
const matrixBlock = html.slice(matrixStart, matrixEnd);

assert.match(html, /data-view="maintenance-plan"/, "maintenance module nav entry should exist");
assert.match(html, /id="view-maintenance-plan"/, "maintenance module view should exist");
assert.match(html, /检修模块/, "maintenance module should use the requested Chinese title");

assert.match(html, /const MAINTENANCE_CYCLE_YEARS\s*=\s*6/, "maintenance cycle should be 6 years");
assert.match(html, /const MAINTENANCE_OUTAGE_INTERVAL_YEARS\s*=\s*2/, "shutdown interval should be every 2 years");
assert.match(html, /const MAINTENANCE_OUTAGE_COUNT\s*=\s*3/, "6-year cycle should contain 3 outages");
assert.match(html, /MAINTENANCE_OUTAGE_PATTERN[\s\S]*A修[\s\S]*C修[\s\S]*C修/, "maintenance cycle should follow A/C/C");
assert.match(html, /durationDays:\s*50/, "A outage should be 50 days");
assert.match(html, /durationDays:\s*30/, "C outage should be 30 days");
assert.match(html, /workloadShare:\s*50/, "A outage should carry 50% workload");
assert.match(html, /workloadShare:\s*25/, "C outages should carry 25% workload");

assert.match(html, /割管取样/, "plan should include cut-tube sampling");
assert.match(html, /射线/, "plan should include radiographic inspection");
assert.match(html, /测厚/, "plan should include thickness measurement");
assert.match(html, /硬度/, "plan should include hardness testing");
assert.match(html, /防磨防爆检查/, "plan should include anti-wear and anti-blast inspection");
assert.match(matrixBlock, /sys:'PSGRQ'[^}]*spec:'[^']*×/, "ISH full inventory spec should include wall thickness");
assert.match(matrixBlock, /sys:'GGRQ'[^}]*spec:'[^']*×/, "HSH full inventory spec should include wall thickness");

assert.match(html, /function buildMaintenanceOutagePlan\s*\(/, "maintenance plan builder should exist");
assert.match(html, /function renderMaintenancePlan\s*\(/, "maintenance plan renderer should exist");

/* 机组检修基线（业主 2026-10 确认）：2号机 2021-11 A修→2023/2025 C修→2027-04 计划A修；
   1号机 2022-10 A修→2024-04/2026-04 C修→2028-04 计划A修。写死年份不得再漂移。 */
assert.match(html, /const MAINTENANCE_UNIT_BASELINES\s*=/, "per-unit maintenance baseline should exist");
assert.match(html, /'2':\s*\{\s*historyLabels:\s*\['2021A修',\s*'2023C修',\s*'2025C修'\],\s*nextA:\s*'2027年4月',\s*cycleStartYear:\s*2025/, "unit 2 baseline should match the confirmed schedule");
assert.match(html, /'1':\s*\{\s*historyLabels:\s*\['2022A修',\s*'2024C修',\s*'2026C修'\],\s*nextA:\s*'2028年4月',\s*cycleStartYear:\s*2026/, "unit 1 baseline should match the confirmed schedule");
assert.doesNotMatch(html, /'2019A修'|'2020A修'|'2021C修', '2023A修'|'2022C修', '2024A修'/, "outdated hardcoded overhaul labels should be removed");
assert.match(html, /2027年4月 A修/, "next overhaul should carry the confirmed April 2027 month");
assert.match(html, /单炉视图锁定机组真实检修基线|单炉视图按机组基线排程/, "single-boiler plan should pin to the unit baseline");
assert.match(html, /function getMaintenanceLedgerSurfaces\s*\(/, "maintenance plan should aggregate full inventory ledger surfaces");
assert.match(html, /function collectMaintenanceHistorySignals\s*\(/, "maintenance plan should collect historical inspection signals");
assert.match(html, /function getLatestMaintenanceContext\s*\(/, "maintenance plan should use the latest maintenance context");
assert.match(html, /function buildAntiWearExpansionRecommendation\s*\(/, "maintenance plan should recommend anti-wear expansion ranges");
assert.match(html, /function splitSurfacesByWorkload\s*\(/, "maintenance plan should split surfaces by A/C/C workload ratio");
assert.match(html, /function exportMaintenancePlanCSV\s*\(/, "maintenance plan should export a CSV checklist");
assert.match(html, /EVENT_CSV_COLUMNS\.join/, "maintenance CSV should reuse the data-entry CSV headers");
assert.match(html, /userDB\.events/, "maintenance optimization should use local historical inspection records");
assert.match(html, /LIFECYCLE_DATA/, "maintenance optimization should consider system lifecycle sample records");
assert.match(html, /historyScore/, "maintenance plan should score heat surfaces from historical data");
assert.match(html, /\.sort[\s\S]*historyScore/, "higher historical risk should be prioritized earlier in the plan");
assert.match(html, /matrix\.forEach|matrix\.map/, "maintenance plan should derive workload from the full inventory matrix");
assert.match(html, /ledgerCount/, "maintenance plan should carry full-inventory tube counts into planning");
assert.match(html, /targetWorkload|workloadTotal/, "A/C/C split should use ledger workload totals");
assert.match(html, /workloadShare/, "coverage should be distributed by A/C/C workload share");
assert.match(html, /最近一次检修|最近检修/, "maintenance UI should explain the latest-maintenance basis");
assert.match(html, /重点补充|扩大检查范围/, "maintenance UI should show anti-wear supplemental and expanded inspection scope");
assert.match(html, /导出CSV清单/, "maintenance UI should provide a CSV export button");
assert.match(html, /现场结果|责任人|完成日期|备注/, "exported checklist should include fill-in fields");
assert.match(html, /计划项|受热面|重点补充\/扩大检查范围/, "exported checklist should carry maintenance plan detail in the data-entry description column");
assert.match(html, /renderMaintenancePlan\(\)/, "maintenance plan should render during initialization");

// 使用真实矩阵与视图生命周期，只替换宿主 DOM、下载和计时器。
const app = readFileSync(resolve(here, '../assets/app/app-v7.9.js'), 'utf8');
const viz = readFileSync(resolve(here, '../assets/app/workload-viz-v1.js'), 'utf8');
function maintenanceHarness(source, db) {
  const elements = new Map();
  const el = id => {
    if(!elements.has(id)) elements.set(id, { id, value: '', classList: { remove() {}, toggle() {} }, scrollIntoView() {}, addEventListener() {} });
    return elements.get(id);
  };
  el('maintenanceCycleStart').value = '2026';
  el('maintenanceSurfaceFilter').options = ['all', 'SLB', 'GZRQ'].map(value => ({ value }));
  const view = el('view-maintenance-plan');
  let active = el('view-dashboard');
  view.classList.toggle = (_, on) => { if(on) active = view; };
  let download;
  const ctx = vm.createContext({
    console, window: {}, URLSearchParams, setInterval() {}, setTimeout() {}, Blob,
    URL: { createObjectURL(blob) { download = blob; return 'blob:test'; }, revokeObjectURL() {} },
    location: { protocol: 'file:', search: '', hash: '' }, history: { replaceState() {} },
    localStorage: { getItem: key => key === 'boiler_user_db' ? JSON.stringify(db) : key === 'blcms-demo-data' ? 'off' : null },
    document: {
      body: el('body'), getElementById: el, addEventListener() {}, createElement: () => ({ click() {} }),
      querySelector: selector => selector === '.view.active' ? active : null,
      querySelectorAll: selector => selector === '.view' ? [view] : []
    }
  });
  const run = code => vm.runInContext(code, ctx);
  run(source.slice(0, source.indexOf('// ========== INIT ==========')));
  run(viz);
  const calls = { heat: 0, positions: 0 };
  ctx.window.BTWorkloadViz.renderHeatmap = (rows, options) => {
    calls.heat++;
    return ctx.window.BTWorkloadViz.heatData(rows, options.surface);
  };
  for(const name of ['matrixExpandCodes', 'buildMaintenanceOverdueRows', 'buildMaintenanceOutagePlan', 'getOverdueStats', 'renderMaintenancePlan']) {
    const original = ctx[name];
    calls[name] = 0;
    ctx[name] = (...args) => {
      calls[name]++;
      const value = original(...args);
      if(name === 'matrixExpandCodes') calls.positions += value.length;
      return value;
    };
  }
  run("viewLifecycle['maintenance-plan'].refresh = renderMaintenancePlan");
  return { ctx, el, run, calls, download: () => download.text(), leave: () => { active = el('view-dashboard'); } };
}

const db = {
  events: [
    { code: '1G-SLB-WB-F000-R001-Q', date: '2014', type: '测厚' },
    { code: '1G-SLB-WB-F000-R001-W001', date: '2018', type: '射线' },
    { code: '2G-SLB-WB-F000-R002-Q', date: '2025', type: '检查', desc: '计划项：检查' },
    { code: '1G-SLB-WB-F000-R999-Q', date: '2026', type: '硬度' }
  ],
  replacements: [{ oldCode: '1G-SLB-WB-F000-R003-Q', newCode: '1G-SLB-WB-F000-R004-Q', date: '2024' }]
};
const { ctx, run, el, calls, download, leave } = maintenanceHarness(app, db);
const coverage = ctx.getDashboardInspectionCoverage('all');
const tasks = ctx.collectDashboardTasks(4);
assert.equal(coverage.seen, 2, '本地有效检查按管位去重，排除计划、换管');
assert.equal(calls.buildMaintenanceOverdueRows, 0);
const expanded = calls.positions;
assert.equal(expanded, 2 * ctx.tubeLedgerMatrixStats().total);
assert.equal(coverage.total, expanded + 1, '矩阵外的本地管位仍进入台账');
for(const unit of ['1', '2']) {
  run(`dashboardUnit = '${unit}'`);
  ctx.getDashboardInspectionCoverage(unit);
  ctx.collectDashboardTasks(4);
}
assert.equal(calls.positions, expanded, '切单炉复用已展开的管位');
ctx.openDashboardMaintenance('all', 'all');
assert.equal(calls.renderMaintenancePlan, 1);
assert.equal(calls.heat, 1);
assert.match(el('maintenancePlanSummary').innerHTML, new RegExp(`命中 ${coverage.gaps.toLocaleString()} 根`));
const before = { ...calls };
el('maintenanceOverdueThreshold').value = '8';
ctx.renderMaintenancePlan();
assert.deepEqual(calls, { ...before, renderMaintenancePlan: 2 }, '切阈值只更新摘要和明细');
assert.match(el('maintenancePlanSummary').innerHTML, new RegExp(`命中 ${(coverage.gaps + 1).toLocaleString()} 根`));
leave();
ctx.openDashboardMaintenance('SLB', 'all');
assert.equal(calls.renderMaintenancePlan, 3, '已初始化的检修视图跳转时也只刷新一次');
assert.equal(calls.heat, 2, '受热面改变需要刷新热图');
ctx.exportMaintenanceOverdueCSV();
const csv = (await download()).split('\n');
assert.equal(csv.length, coverage.bySurface.find(s => s.sys === 'SLB').gaps + 1, 'CSV 不受可见 120 行限制');
assert.ok(csv.length > 121);
el('maintenanceLocalChecks').checked = false;
ctx.renderMaintenancePlan();
assert.equal(calls.heat, 3);
assert.equal(calls.buildMaintenanceOutagePlan, 1);
const full = ctx.buildMaintenanceOverdueRows(2026, 'all');
const eligible = full.filter(row => ['P1', 'P2', 'P3'].includes(row.priority));
assert.equal(tasks.overdueCount, eligible.length);
assert.deepEqual(Array.from(tasks.tasks, t => t.code), Array.from(eligible.slice(0, 4), r => r.code));
assert.equal(eligible.length, coverage.total - 4, '复测口径包含计划文本中的检查与两条换管登记');
assert.equal(calls.positions, expanded);
run("userDB.events[0].type = userDB.events[1].type = '计划'; invalidateTubeDataCache()");
assert.equal(ctx.getDashboardInspectionCoverage('1').seen, 1);
assert.equal(calls.positions, expanded * 1.5, '修订后只展开所需单炉');

// 小样本覆盖实际会被全厂未检行遮住的分层边界与名额规则。
const sample = maintenanceHarness(app, { events: [], replacements: [] });
const codes = Array.from({ length: 8 }, (_, i) => `1G-SLB-WB-F000-R00${i + 1}-Q`);
sample.ctx.getGeneratedTubeLedgerRows = () => codes.map(code => ({ code, sys: 'SLB' })).reverse();
sample.ctx.extractThicknessData = code => codes.indexOf(code) < 2 ? [{ val: codes.indexOf(code) + 1 }] : [];
sample.ctx.resolveMaterialTheoryThickness = () => ({});
sample.ctx.assessReplacementWarning = val => ({ level: val === 1 ? 'replace-soon' : 'replace', label: '检查' });
sample.ctx.records = ['2014', '2012', '2020', '2018', '2016', '2014', '2014', '2011'].map((date, i) => ({ date, code: codes[i], type: '检查' }));
sample.run('userDB.events = records');
const mixed = sample.ctx.collectDashboardTasks(6);
assert.equal(mixed.replaceCount, 2);
assert.equal(mixed.overdueCount, 5, '排除换管和 P4，复测计数不受名额限制');
assert.deepEqual(Array.from(mixed.tasks, row => row.code), [codes[1], codes[7], codes[5], codes[6], codes[0], codes[4]]);
assert.deepEqual(Array.from(sample.ctx.collectDashboardTasks(2).tasks, row => row.code), [codes[1], codes[0]], '换管先占名额');
assert.equal(sample.ctx.collectDashboardTasks(0).overdueCount, 5);
assert.equal(sample.ctx.collectDashboardTasks(7).tasks.at(-1).priority, 'P3');

console.log('ok - maintenance ledger, dashboard tasks, filters, lifecycle and CSV');
