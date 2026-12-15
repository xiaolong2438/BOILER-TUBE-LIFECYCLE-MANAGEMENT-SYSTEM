import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const read = p => readFileSync(new URL('../assets/app/' + p, import.meta.url), 'utf8');
const appSrc = read('app-v7.9.js');
const spatialSrc = read('spatial-map-v1.js');
const quadSrc = read('tube-quad-timeline-v1.js');

function createSandbox(events = [], replacements = []) {
  const el = () => ({ innerHTML: '', value: '', style: {}, dataset: {}, querySelector: () => null, querySelectorAll: () => [], scrollIntoView() {}, addEventListener() {} });
  const els = new Map();
  const document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: id => { if (!els.has(id)) els.set(id, el()); return els.get(id); },
    addEventListener() {}
  };
  const win = { userDB: { events, replacements } };
  const ctx = vm.createContext({
    document, window: win, console, URLSearchParams,
    location: { protocol: 'file:', hash: '', search: '' },
    localStorage: { getItem: k => k === 'boiler_user_db' ? JSON.stringify({ events, replacements }) : k === 'blcms-demo-data' ? 'off' : null, setItem() {}, removeItem() {} },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}
  });
  vm.runInContext(appSrc.split('// ========== INIT ==========')[0], ctx);
  ctx.window.userDB = ctx.userDB;
  vm.runInContext(spatialSrc, ctx);
  vm.runInContext(quadSrc, ctx);
  return ctx;
}

test('空间数字孪生：8 大受热面均能生成切面并展开二维屏×管坐标网格', () => {
  const ctx = createSandbox();
  const api = ctx.window.BTSpatialMap;
  for (const sys of ['SLB', 'DPGRQ', 'PSGRQ', 'GGRQ', 'GZRQ', 'DGRQ', 'DZRQ', 'SMQ']) {
    const slices = api.slicesForSurface(sys);
    assert.ok(slices.length >= 1, `${sys} 应至少生成 1 个切面`);
    const grid = api.buildSliceGrid(slices[0], '1');
    assert.ok(grid.rows.length > 0 && grid.colLabels.length > 0, `${sys} 切面应展开为非空二维网格`);
  }
  /* 高过入口/出口腿切面数量与维度校验 */
  const ggrqSlices = api.slicesForSurface('GGRQ');
  const gqF = ggrqSlices.find(s => s.label.includes('高温过热器') && s.dir === 'F');
  const grid = api.buildSliceGrid(gqF, '1');
  assert.equal(grid.rows.length, 32, '高过管屏应为 32 片');
  assert.equal(grid.colLabels.length, 12, '高过单腿应为 12 回路');
  assert.equal(grid.rows[0].cells[0].code, '1G-GGRQ-GQ-L001-F001-Q');
});

test('空间热力状态着色：准确区分触阈/确认缺陷、逼近/硬度异常、正常、已换管与未见记录', () => {
  const events = [
    { boiler: '1', code: '1G-SLB-WB-F000-R001-Q', spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 6.30, date: '2026-04-08', datePrecision: '日' },
    { boiler: '1', code: '1G-SLB-WB-F000-R002-Q', spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '硬度', hardness: 110, date: '2026-04-08', datePrecision: '日' },
    { boiler: '1', code: '1G-SLB-WB-F000-R003-Q', spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 7.20, date: '2026-04-08', datePrecision: '日' },
    { boiler: '1', code: '1G-SLB-WB-F000-R004-Q', type: '无损检测', desc: '发现裂纹', date: '2026-04-08', datePrecision: '日' }
  ];
  const replacements = [
    { boiler: '1', oldCode: '1G-SLB-WB-F000-R005-Q', newCode: '1G-SLB-WB-F000-R005-Q', date: '2026-04-10', reason: '换管' }
  ];
  const ctx = createSandbox(events, replacements);
  const api = ctx.window.BTSpatialMap;
  const slbFront = api.slicesForSurface('SLB')[0];
  const grid = api.buildSliceGrid(slbFront, '1');
  const row0 = grid.rows[0].cells;
  assert.equal(row0[0].status, 'critical', '壁厚触阈应标红 critical');
  assert.equal(row0[1].status, 'warn', '硬度偏低应标黄 warn');
  assert.equal(row0[2].status, 'normal', '实测高于下限应标绿 normal');
  assert.equal(row0[3].status, 'critical', '确认裂纹应标红 critical');
  assert.equal(row0[4].status, 'replaced', '仅登记换管应标蓝斜纹 replaced');
  assert.equal(row0[5].status, 'uninspected', '无记录应为 uninspected');
});

test('高亮只修改当前网格和图例，切换机组或刷新仍重建并保留高亮', () => {
  const ctx = createSandbox();
  const host = ctx.document.getElementById('inventorySpatialHost');
  const api = ctx.window.BTSpatialMap;
  let writes = 0, html, visits = 0;
  Object.defineProperty(host, 'innerHTML', { set(value) { writes++; html = value; } });
  const pills = ['all', 'warn'].map(smFilter => ({ dataset: { smFilter }, setAttribute(k, v) { this[k] = v; } }));
  const cells = ['warn', 'normal'].map(status => ({ classList: {
    contains: name => name === `sm-c-${status}`,
    toggle(name, dim) { visits++; this[name] = dim; }
  } }));
  host.querySelectorAll = selector => selector === '[data-sm-filter]' ? pills : cells;
  const click = (selector, node) => host.onclick({ target: { closest: s => s === selector ? node : null } });
  api.renderTubeMatrix(host, { unit: '1', sys: 'SLB' });
  click('[data-sm-filter]', pills[1]);
  click('[data-sm-filter]', pills[1]);
  assert.equal(visits, 2);
  assert.deepEqual(cells.map(c => c.classList['is-dim']), [false, true]);
  assert.deepEqual(pills.map(p => p['aria-pressed']), ['false', 'true']);
  assert.equal(writes, 1);
  click('[data-sm-unit]', { dataset: { smUnit: '2' } });
  assert.match(html, /data-sm-code="2G-SLB/);
  assert.match(html, /sm-c-uninspected is-dim/);
  api.refreshInventorySpatial();
  assert.equal(writes, 3);
  click('[data-sm-filter]', pills[0]);
  assert.deepEqual(cells.map(c => c.classList['is-dim']), [false, false]);
  assert.equal(writes, 3);
});

test('单管四轨同步时间轴：换管前后壁厚不连线、月精度不进壁厚折线、超温无数据时不假定零超温', () => {
  const code = '1G-SLB-WB-F000-R010-Q';
  const events = [
    { boiler: '1', code, spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 6.8, date: '2022-05-01', datePrecision: '日' },
    { boiler: '1', code, spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 6.4, date: '2023-05-01', datePrecision: '日' },
    { boiler: '1', code, spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 7.4, date: '2025-05-01', datePrecision: '日' },
    { boiler: '1', code, spec: 'Φ63.5×7.5', material: 'SA-210C', pipeType: 'straight', type: '测厚', thickness: 5.0, date: '2026-04', datePrecision: '月' },
    { boiler: '1', code, spec: 'Φ63.5×7.5', material: 'SA-210C', type: '硬度', hardness: 145, date: '2025-05-01', datePrecision: '日' }
  ];
  const replacements = [{ boiler: '1', oldCode: code, newCode: code, date: '2024-06-01', reason: '换管' }];
  const ctx = createSandbox(events, replacements);
  const quad = ctx.window.BTQuadTimeline;
  const data = quad.buildQuadData(code, null);
  assert.equal(data.thickness.length, 3, '月精度记录不得进入壁厚折线');
  assert.equal(data.replacements.length, 1);
  const svg = quad.renderSVG(data);
  assert.match(svg, /换管 2024-06-01/);
  assert.match(svg, /共享温度证据按需加载/);
  /* 换管前 2 点连成 1 条 path，换管后仅 1 点不跨换管日连线 → 仅 1 条壁厚 path */
  const pathCount = (svg.match(/class="qt-line"/g) || []).length;
  assert.equal(pathCount, 1, '换管前与换管后测厚点不得跨换管线相连');
});
