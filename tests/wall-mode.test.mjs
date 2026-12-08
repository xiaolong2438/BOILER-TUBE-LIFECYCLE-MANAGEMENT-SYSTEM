import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../assets/app/wall-mode-v1.js', import.meta.url), 'utf8');

function fixture() {
  const nodes = new Map();
  const zoom = { innerWidth: 1920, innerHeight: 1080 };
  const calls = [];
  const makeNode = () => ({
    dataset: {}, style: {}, classList: { toggle() {} }, events: {},
    setAttribute() {}, querySelectorAll: () => [],
    querySelector(selector) { return nodes.get(selector.slice(1)); },
    addEventListener(type, callback) { this.events[type] = callback; },
    appendChild(node) { nodes.set(node.id, node); }
  });
  const root = makeNode();
  root.dataset.mode = 'wall';
  const stage = makeNode();
  nodes.set('wallStage', stage);
  for (const id of ['wsCoverage', 'wsCoverageFoot', 'wsRankList', 'wsMtx', 'wsTasks', 'wsCounts', 'wsSigs', 'wsKpis']) {
    nodes.set(id, makeNode());
  }
  const zones = makeNode();
  const heat = makeNode();
  heat.querySelector = () => heat.svg;
  heat.appendChild = svg => { heat.svg = svg; };
  nodes.set('wsHeat', heat);
  const document = {
    documentElement: root, body: makeNode(), readyState: 'loading', addEventListener() {},
    getElementById: id => nodes.get(id), createElement: makeNode,
    createElementNS: () => ({ ...makeNode(), querySelector: selector => selector === '#wsZones' ? zones : null })
  };
  nodes.set('wsZones', zones);
  const codeA = '1G-SLB-A-Q';
  const codeB = '1G-SLB-A-W';
  const codeC = '1G-SLB-B-Q';
  const codeD = '1G-SLB-C-Q';
  const codeE = '2G-GGRQ-D-Q';
  const realEvents = [
    { code: codeA, kind: 'thickness', value: 2 }, { code: codeA, kind: 'thickness', value: 2 },
    { code: codeB, kind: 'uncertain' }, { code: codeC, kind: 'negated' },
    { code: codeD, kind: 'unmatched', value: 7 }, { code: codeE, kind: 'uncertain' }
  ];
  const window = { ...zoom, setTimeout() {}, addEventListener() {} };
  const context = {
    window, document, requestAnimationFrame() {}, localStorage: { getItem() {}, setItem() {} },
    dashboardUnit: '1', userDB: { events: realEvents, replacements: [{ newCode: '1G-SLB-NEW-Q' }, { newCode: codeE }] },
    codeMatchesDashboardUnit: (code, unit) => unit === 'all' || code.startsWith(unit + 'G-'),
    tubePositionKey: code => code.replace(/-[QW]$/, ''),
    getCodeSystem: code => code.split('-')[1],
    currentTubeEvents: code => realEvents.filter(event => event.code === code),
    demoDataEnabled: () => true,
    systemLifecycleData: () => assert.fail('wall must not fetch demo lifecycle records'),
    getDashboardScopedWarnings: () => assert.fail('wall must not fetch pre-truncated or demo warnings'),
    extractThicknessData(code, options) {
      assert.equal(options.includeSystem, false);
      return realEvents.filter(event => event.code === code && event.value).map(event => ({ val: event.value }));
    },
    resolveMaterialTheoryThickness: code => code !== codeD,
    assessReplacementWarning: (value, matched) => matched
      ? { margin: value - 3, level: 'replace', label: '更换预警' } : { margin: null, level: 'unknown' },
    classifyInspectionFindings: ({ kind }) => ['uncertain', 'negated'].includes(kind) ? [{ assertion: kind, keyword: '裂纹' }] : [],
    getDashboardInspectionCoverage(unit) {
      const bySurface = unit === '1' ? [{ sys: 'SLB', total: 3, seen: 1, gaps: 2 }]
        : [{ sys: 'GGRQ', total: 7, seen: 1, gaps: 6 }];
      return { ...bySurface[0], bySurface };
    },
    openDashboardMaintenance: (...args) => calls.push(['maintenance', ...args]),
    openTubeProfile: (code, options) => calls.push(['profile', code, options.profileOnly])
  };
  vm.runInNewContext(script, context);
  return { context, window, nodes, root, calls, stage, codeA, codeE };
}

test('wall uses exact inspection denominators and distinct real risk positions', () => {
  const { window, context, codeA } = fixture();
  const first = window.__wallModel('1');
  const slb = first.surfaces.find(row => row.sys === 'SLB');
  assert.deepEqual([slb.seen, slb.total, slb.gaps], [1, 3, 2]);
  assert.deepEqual([slb.hits, slb.screened, slb.high], [1, 2, 1], 'Q/W same position; negated evidence is not a hit; unmatched threshold is not normal');
  assert.equal(first.warnings[0].code, codeA);
  assert.equal(first.replaced, 1);
  assert.equal(first.replaceCount, 1);
  const second = window.__wallModel('2');
  assert.equal(second.surfaces.find(row => row.sys === 'SLB').screened, 0, 'no plant-wide fallback');
  assert.equal(second.coverage.total, 7);
  assert.equal(second.warnings.length, 1);
  assert.equal(context.dashboardUnit, '1', 'explicit model scope does not mutate selection');
});

test('wall shows independent coverage and risk denominators, not a funnel', () => {
  const { window, nodes } = fixture();
  window.refreshWallMode();
  assert.match(nodes.get('wsCoverage').innerHTML, /1 \/ 3（33\.3%）/);
  assert.match(nodes.get('wsCoverage').innerHTML, /2 \/ 3（66\.7%）/);
  assert.match(nodes.get('wsCoverage').innerHTML, /更换登记（条）/);
  assert.match(nodes.get('wsMtx').innerHTML, /1 \/ 2（50\.0%）/);
  assert.match(nodes.get('wsRankList').innerHTML, /data-wall-unit="1"/);
  assert.match(nodes.get('wsTasks').innerHTML, /2 \/ 3（66\.7%）/);
  assert.match(nodes.get('wsZones').innerHTML, /1 \/ 2/);
  assert.match(nodes.get('wsZones').innerHTML, /data-wall-sys="SLB" data-wall-unit="1"/);
  assert.doesNotMatch(nodes.get('wallStage').innerHTML, /漏斗|流失|闭环率/);
});

test('zero known ledger positions is unavailable coverage, not 0% coverage', () => {
  const { window, context, nodes } = fixture();
  context.getDashboardInspectionCoverage = () => ({ bySurface: [], total: 0, seen: 0, gaps: 0 });
  window.refreshWallMode();
  assert.match(nodes.get('wsCoverage').innerHTML, /暂无可统计台账管位/);
  assert.match(nodes.get('wsKpis').innerHTML, /实际检查覆盖率<\/div><div class="ws-kpi-v">—<\/div>/);
});

test('mouse and keyboard drilldowns retain the rendered unit; risk opens the tube archive', () => {
  const { window, context, root, calls, stage, codeE } = fixture();
  context.dashboardUnit = '2';
  window.refreshWallMode();
  const surface = { dataset: { wallSys: 'GGRQ', wallUnit: '2' } };
  context.dashboardUnit = '1';
  let prevented = false;
  stage.events.keydown({ key: 'Enter', preventDefault: () => { prevented = true; }, target: { closest: () => surface } });
  assert.ok(prevented);
  assert.deepEqual(calls.pop(), ['maintenance', 'GGRQ', '2']);
  assert.equal(root.dataset.mode, 'full');
  root.dataset.mode = 'wall';
  stage.events.click({ target: { closest: selector => selector === '[data-wall-sys]' ? surface : null } });
  assert.deepEqual(calls.pop(), ['maintenance', 'GGRQ', '2']);
  root.dataset.mode = 'wall';
  stage.events.click({ target: { closest: selector => selector === '[data-wall-code]' ? { dataset: { wallCode: codeE } } : null } });
  assert.deepEqual(calls.pop(), ['profile', codeE, true]);
});
