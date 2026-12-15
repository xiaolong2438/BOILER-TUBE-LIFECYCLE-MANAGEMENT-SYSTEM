import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../assets/app/overtemperature-v1.js', import.meta.url), 'utf8');
const parser = readFileSync(new URL('../assets/app/overtemperature-import-v1.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const summary = label => ({ summary: { recordCount: 0 }, byPoint: [], label });
function setup({ lazy = false, realCore = false } = {}) {
  const elements = new Map(), listeners = {}, calls = [], groups = [], ready = [];
  let active = true, failImport = false;
  const element = () => ({ innerHTML: '', setAttribute() {}, focus() { this.focused = true; }, scrollIntoView() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
  const root = { ...element(), addEventListener(name, fn) { listeners[name] = fn; }, contains() { return true; }, querySelectorAll() { return []; }, querySelector(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); } };
  const document = { readyState: 'complete', hidden: false, addEventListener() {}, getElementById(id) { return id === 'ot-app' ? root : id === 'view-overtemperature' ? { classList: { contains: () => active } } : null; } };
  const box = { console, document, URLSearchParams, setTimeout, clearTimeout, localStorage: { getItem() { return null; } }, BTOvertemperatureCore: { MATRIX: [], formatTime: String, parseTime: value => Number(value), resolveConfig() { return null; } }, fetch(url) { return new Promise(resolve => calls.push({ url, finish(data, status = 200) { resolve({ ok: status === 200, status, text: async () => JSON.stringify(data) }); } })); } };
  let clock = Date.now();
  box.Date = class extends Date { static now() { return clock; } };
  box.advance = ms => { clock += ms; };
  box.window = box;
  if (lazy) box.BTLazy = { isReady() { return false; }, onReady(group, fn) { ready.push(fn); }, async ensure(group) { groups.push(group); if (failImport) throw new Error('simulated import failure'); vm.runInContext(parser, context); } };
  const context = vm.createContext(box);
  if (realCore) for (const file of ['assistant-core-v1.js', 'overtemperature-core-v1.js']) vm.runInContext(readFileSync(new URL('../assets/app/' + file, import.meta.url), 'utf8'), context);
  vm.runInContext(source, context);
  const click = (action, id, data) => listeners.click({ target: { closest: () => ({ dataset: { action, id, ...data } }) } });
  const pick = (id, checked) => listeners.change({ target: { dataset: { timePoint: id }, checked } });
  const filter = values => listeners.submit({ preventDefault() {}, target: { id: 'ot-filter-form', elements: { namedItem: key => ({ value: values[key] || '' }) } } });
  return { box, root, calls, groups, ready, elements, click, pick, filter, setImportFailure(value) { failImport = value; }, setActive(value) { active = value; } };
}

{
  const t = setup({ lazy: true });
  assert.equal(t.calls.length, 0, 'module start waits for bundle completion');
  t.ready[0]();
  const first = t.box.BTOvertemperature.refresh();
  assert.equal(t.box.BTOvertemperature.refresh(), first, 'duplicate refresh shares the exact in-flight promise');
  await tick();
  assert.equal(t.calls.length, 2, 'one summary and one options request across startup and bundle completion');
  t.calls.find(c => c.url.includes('/summary')).finish(summary('first'));
  t.calls.find(c => c.url.includes('/points')).finish({ items: [], total: 0 });
  await first;
  assert.deepEqual(t.groups, [], 'ordinary rendering never requests the import parser');
  await t.click('importReport');
  assert.deepEqual(t.groups, ['overtemperature-import']);
  assert.match(t.elements.get('#ot-composer').innerHTML, /导入月度超温报表/);
  await t.click('closeImport');
  await t.click('importPoints');
  assert.equal(t.groups.length, 1, 'already loaded parser is reused');
  assert.match(t.elements.get('#ot-composer').innerHTML, /导入基础测点台账/);
}

{
  const t = setup({ lazy: true });
  t.setImportFailure(true);
  await t.click('importPoints');
  assert.match(t.elements.get('#ot-sync').innerHTML, /simulated import failure/);
  t.setImportFailure(false);
  await t.click('importPoints');
  assert.equal(t.groups.length, 2, 'failed explicit activation can retry');
  assert.match(t.elements.get('#ot-composer').innerHTML, /导入基础测点台账/);
}

{
  const t = setup();
  const original = t.box.BTOvertemperature.refresh();
  await tick();
  const forced = t.box.BTOvertemperature.refresh({ force: true });
  assert.notEqual(original, forced, 'force supersedes an identical request');
  await tick();
  assert.equal(t.calls.filter(c => c.url.includes('/points')).length, 1, 'overlapping refreshes share options loading');
  const summaries = t.calls.filter(c => c.url.includes('/summary'));
  summaries[1].finish(summary('latest'));
  t.calls.find(c => c.url.includes('/points')).finish({ items: [], total: 0 });
  await forced;
  summaries[0].finish({ error: 'old failure' }, 500);
  await original;
  assert.doesNotMatch(t.elements.get('#ot-sync').innerHTML, /old failure|HTTP 500/, 'stale failures do not overwrite newer success');
  t.box.advance(14999);
  await t.box.BTOvertemperature.refresh();
  assert.equal(t.calls.filter(c => c.url.includes('/summary')).length, 2, 'reuse the current scope within 15 seconds');
  t.box.advance(1);
  const next = t.box.BTOvertemperature.refresh();
  await tick();
  assert.equal(t.calls.filter(c => c.url.includes('/summary')).length, 3, 'reload at expiry');
  t.calls.at(-1).finish(summary('next'));
  await next;
}

{
  const t = setup();
  const initial = t.box.BTOvertemperature.refresh();
  await tick();
  t.calls.find(c => c.url.includes('/summary')).finish(summary('initial'));
  t.calls.find(c => c.url.includes('/points')).finish({ items: [], total: 0 });
  await initial;
  await t.click('tab', 'records');
  await tick();
  const oldRecords = t.calls.at(-1);
  assert.ok(oldRecords.url.includes('/records'));
  assert.equal(t.calls.length, 3, 'changing tabs reuses the same scope');
  const changed = t.click('unit', '2');
  await tick();
  const concurrent = t.calls.filter(c => c.url.includes('unit=2'));
  assert.equal(concurrent.length, 2);
  concurrent.find(c => c.url.includes('/records')).finish({ items: [{ id: 'new', pointId: 'new', note: 'READY', kind: 'observation' }], total: 1 });
  await tick();
  assert.match(t.elements.get('#ot-content').innerHTML, /READY/, 'page renders while summary is pending');
  concurrent.find(c => c.url.includes('/summary')).finish({ message: 'slow summary failed' }, 500);
  await changed;
  assert.match(t.elements.get('#ot-content').innerHTML, /READY/);
  assert.match(t.elements.get('#ot-sync').innerHTML, /slow summary failed/);
  const rendered = t.elements.get('#ot-content').innerHTML;
  oldRecords.finish({ items: [{ id: 'stale', pointId: 'old', note: 'STALE RECORD', kind: 'observation' }], total: 1 });
  await tick();
  assert.equal(t.elements.get('#ot-content').innerHTML, rendered, 'late records cannot mutate the newer filtered list');
}

const point = id => ({ id, unit: '1', tag: id.toUpperCase(), name: id, revision: 1 });
const rows = (...ids) => ({ summary: { recordCount: 0 }, byPoint: ids.map(id => ({ point: point(id), summary: { recordCount: 0, intervals: [] } })) });
{
  const t = setup({ realCore: true });
  t.box.BTOvertemperatureSeed = { getSnapshot: () => ({ points: [point('seed')], configs: [], records: [] }) };
  await tick();
  await t.click('tab', 'points');
  const refresh = t.box.BTOvertemperature.refresh();
  await tick();
  const remote = t.calls.filter(c => c.url.includes('/points')).at(-1);
  assert.notEqual(remote, t.calls.find(c => c.url.includes('/points')));
  t.calls.find(c => c.url.includes('/summary')).finish({}, 404);
  assert.equal(await Promise.race([refresh.then(() => true), tick().then(() => false)]), true, 'seed fallback does not wait for obsolete remote page');
  const rendered = t.elements.get('#ot-content').innerHTML;
  assert.match(rendered, /SEED/);
  remote.finish({ items: [point('obsolete')], total: 1 });
  await tick();
  assert.equal(t.elements.get('#ot-content').innerHTML, rendered);
}

const params = call => new URLSearchParams(call.url.split('?')[1]);
for (const tab of ['points', 'records']) {
  const t = setup();
  await tick();
  const options = t.calls.find(c => c.url.includes('/points'));
  t.calls.find(c => c.url.includes('/summary')).finish(rows('p'));
  await tick();
  assert.match(t.elements.get('#ot-content').innerHTML, /测点超温时长排行/, 'slow options do not block analysis');
  await t.click('tab', tab);
  await tick();
  const page = i => ({ items: [tab === 'points' ? point('p' + i) : { id: String(i), pointId: 'p', note: 'page ' + i }], total: 600, nextCursor: 'c' + (i + 1) });
  t.calls.at(-1).finish(page(0));
  await tick();
  assert.match(t.elements.get('#ot-content').innerHTML, /第 1 页/);
  options.finish({ message: 'option failure' }, 500);
  await tick();
  assert.match(t.elements.get('#ot-option-status').innerHTML, /option failure/);
  for (let i = 1; i <= 10; ++i) {
    const next = t.click('next');
    await tick();
    assert.equal(t.calls.length, i + 3, 'each click issues just one request');
    const call = t.calls.at(-1);
    assert.ok(call.url.includes('/' + tab + '?'));
    assert.equal(params(call).get('cursor'), 'c' + i);
    call.finish(page(i));
    await next;
  }
  assert.match(t.elements.get('#ot-content').innerHTML, /第 11 页/);
  assert.equal(t.calls.filter(c => c.url.includes('/summary')).length, 1, 'ten successive pages add zero summaries');
  const back = t.click('prev');
  await tick();
  assert.equal(params(t.calls.at(-1)).get('cursor'), 'c9');
  t.calls.at(-1).finish(page(9));
  await back;
}

{
  const t = setup();
  t.box.switchView = () => {};
  t.box.BTOvertemperature.openForTube('tube-a');
  await tick();
  const data = { ...rows('p', 'q'), tubeEvidence: { summary: {}, points: [] } };
  t.calls.find(c => c.url.includes('/points')).finish({ items: [point('p')], total: 2, nextCursor: 'more' });
  t.calls.find(c => c.url.includes('/summary')).finish(data);
  await tick();
  t.filter({ q: 'xyz', sys: 'GGRQ', from: '1', to: '3' });
  await tick();
  assert.equal(params(t.calls.at(-1)).get('tubeCode'), 'tube-a');
  t.calls.at(-1).finish(data);
  await tick();
  await t.click('tab', 'records');
  await tick();
  const recordQuery = params(t.calls.at(-1));
  assert.equal(recordQuery.get('pointId'), 'p,q', 'full keyword matches precede tube filtering and include unloaded options');
  assert.equal(recordQuery.get('tubeCode'), null);
  assert.equal(recordQuery.get('sys'), 'GGRQ');
  assert.equal(recordQuery.get('from'), '1');
  assert.equal(recordQuery.get('to'), '3');
  assert.equal(recordQuery.get('includeVoid'), 'true');
  t.calls.at(-1).finish({ items: [], total: 0 });
  await tick();
  t.filter({ q: 'none' });
  await tick();
  const empty = t.calls.at(-1);
  empty.finish({ ...data, byPoint: [] });
  await tick();
  assert.equal(t.calls.at(-1), empty, 'no matches must not query all records');
  t.filter({ q: 'too many' });
  await tick();
  t.calls.at(-1).finish({ ...data, byPoint: Array(101).fill(data.byPoint[0]) });
  await tick();
  assert.match(t.elements.get('#ot-sync').innerHTML, /超过 100/);
}

{
  const t = setup({ realCore: true });
  t.box.BTOvertemperatureSeed = { getSnapshot: () => ({ points: [point('seed')], configs: [], records: [] }) };
  await tick();
  const oldOptions = t.calls.find(c => c.url.includes('/points'));
  t.calls.find(c => c.url.includes('/summary')).finish(rows('remote'));
  await tick();
  const manual = t.click('refresh');
  await tick();
  const fresh = t.calls.slice(2);
  fresh.find(c => c.url.includes('/summary')).finish(rows());
  await tick();
  assert.doesNotMatch(t.elements.get('#ot-sync').innerHTML, /预置基线/);
  fresh.find(c => c.url.includes('/points')).finish({ items: [], total: 0 });
  await manual;
  assert.match(t.elements.get('#ot-sync').innerHTML, /预置基线[\s\S]*同步基线到共享库/);
  oldOptions.finish({ items: [point('obsolete')], total: 99 });
  await tick();
  assert.doesNotMatch(t.elements.get('#ot-option-status').innerHTML, /99/);
  await t.click('tab', 'points');
  await tick();
  assert.equal(t.calls.length, 4, 'seed list is local');
  assert.match(t.elements.get('#ot-content').innerHTML, /SEED/);
  await t.click('tab', 'analysis');
  const write = t.click('syncIplat');
  assert.match(t.calls.at(-1).url, /sync-iplat/);
  t.calls.at(-1).finish({ createdPoints: 1 });
  await tick();
  assert.match(t.calls.at(-2).url, /points/);
  assert.match(t.calls.at(-1).url, /summary/);
  t.calls.at(-2).finish({ items: [point('real')], total: 1 });
  t.calls.at(-1).finish(rows('real'));
  await write;
  assert.doesNotMatch(t.elements.get('#ot-filters').innerHTML, /SEED/);
  assert.match(t.elements.get('#ot-filters').innerHTML, /REAL/);
  const update = t.click('unit', '2');
  await tick();
  assert.equal(params(t.calls.at(-1)).get('unit'), '2');
  t.calls.at(-1).finish(rows());
  await update;
  assert.doesNotMatch(t.elements.get('#ot-sync').innerHTML, /预置基线/, 'empty filtered result does not imply empty database');
  const error = t.click('refresh');
  await tick();
  t.calls.at(-2).finish({ items: [], total: 0 });
  t.calls.at(-1).finish({ message: 'summary failure' }, 500);
  await error;
  assert.match(t.elements.get('#ot-sync').innerHTML, /summary failure/);
  assert.doesNotMatch(t.elements.get('#ot-sync').innerHTML, /预置基线/);
}

{
  const t = setup({ realCore: true });
  const start = Date.parse('2026-01-01T00:00:00+08:00');
  const configs = ['GGRQ', 'DGRQ'].map((sys, i) => ({ id: sys, pointId: 'p', effectiveFrom: start + (i - 1) * 1000, regions: [{ sys }] }));
  const obs = (note, time, configId) => ({ id: note, note, kind: 'observation', pointId: 'p', configId, startAt: start + time, endAt: null, status: 'active' });
  const records = [obs('before', -1000, 'GGRQ'), obs('wrong-region', 0, 'DGRQ'), obs('in-range', -500, 'GGRQ')];
  t.box.BTOvertemperatureSeed = { getSnapshot: () => ({ points: [point('p')], configs, records }) };
  t.filter({ sys: 'GGRQ', from: '2025-12-31T23:59:59.500+08:00' });
  await tick();
  t.calls.find(c => c.url.includes('/summary')).finish({}, 404);
  await tick();
  t.calls.find(c => c.url.includes('/points')).finish({ items: [point('obsolete')], total: 500 });
  await t.click('tab', 'records');
  await tick();
  const html = t.elements.get('#ot-content').innerHTML;
  assert.match(html, /in-range/);
  assert.doesNotMatch(html, /before|wrong-region/);
  assert.doesNotMatch(t.elements.get('#ot-option-status').innerHTML, /500/);
  assert.doesNotMatch(t.elements.get('#ot-sync').innerHTML, /同步基线到共享库/, 'offline is not confirmed empty');
}

{
  const t = setup({ realCore: true });
  const report = [];
  const serialize = value => JSON.parse(JSON.stringify(value));
  t.box.addOperationalVizToReport = value => report.push(serialize(value));
  const from = Date.parse('2026-10-01T00:00:00+08:00'), hour = 3600000;
  const makePoint = (id, start, end) => ({ point: { id, name: '同名测点', unit: '2', tag: id.toUpperCase() }, summary: { durationMs: (end - start) * hour, recordCount: 1, intervals: [{ startAt: from + start * hour, endAt: from + end * hour }] } });
  const p = makePoint('p', 0, 3), q = makePoint('q', 1, 2);
  const initial = t.box.BTOvertemperature.refresh();
  await tick();
  const data = { summary: { recordCount: 2, intervalRecordCount: 2, intervals: p.summary.intervals }, byPoint: [q, p] };
  t.calls.find(c => c.url.includes('/summary')).finish(data);
  t.calls.find(c => c.url.includes('/points')).finish({ items: [], total: 0 });
  await initial;
  const content = t.elements.get('#ot-content'), html = content.innerHTML;
  assert.match(html, /每月超温测点数[\s\S]*测点超温时长排行/, '首屏以月度趋势和重点测点两张图为主');
  assert.match(html, /ot-rank-row[^>]*data-id="p"[\s\S]*ot-rank-row[^>]*data-id="q"/, 'ranking sorts by effective duration, not API order');
  assert.doesNotMatch(html, /<table/, '首屏不直接铺开表格');
  assert.equal((html.match(/data-action="queryPanel"/g) || []).length, 4, '四类明细默认收起');
  assert.match(html, /data-action="queryPanel" data-id="ledger"[^>]*aria-expanded="false"/, '台账查询默认收起');
  assert.doesNotMatch(html, /ot-point-trend|ot-heatmap|ot-time-overlap/, '次要视图与时间轴不在首屏渲染');

  await t.click('queryPanel', 'ledger');
  assert.match(t.elements.get('#ot-query-body').innerHTML, /<table/, '点击查询才生成台账');
  await t.click('queryPanel', 'ledger');
  assert.equal(t.elements.get('#ot-query-body').innerHTML, '', '再次点击收起台账');

  await t.click('analysisView', 'timeline');
  assert.match(t.elements.get('#ot-analysis-view').innerHTML, /ot-time-overlap[\s\S]*data-lane="overlap"[\s\S]*2 个不同测点[\s\S]*ot-time-union/);

  await t.click('timelineDetail', undefined, { lane: 'overlap', index: '0' });
  const detail = t.elements.get('#ot-time-detail');
  assert.equal(detail.focused, true);
  assert.match(detail.innerHTML, /2 个不同测点[\s\S]*data-action="timelineParticipant" data-id="0"[\s\S]*data-action="timelineParticipant" data-id="1"/);
  await t.click('timelineParticipant', '1');
  assert.match(detail.innerHTML, /2# · P[\s\S]*1:00:00[\s\S]*data-action="timelineSources"/);
  await t.click('timelineReport');
  assert.match(report[0].scope, /多测点重叠 1:00:00 · 任一测点覆盖的时间并集 3:00:00/);
  assert.deepEqual(report[0].rows.slice(0, 2).map(r => r.slice(3)), [['1:00:00', 2], ['3:00:00', '不适用']]);
  t.pick('q', false);
  assert.match(t.elements.get('#ot-time-view').innerHTML, /无核定重叠/);
  await t.click('timelineReport');
  assert.match(report[1].scope, /对照 1\/2 个测点[\s\S]*多测点重叠 0:00:00/);
  assert.equal(report[1].rows.some(r => r[0].includes('# · Q')), false);

  for (const [view, expected] of [['month', /月份 × 测点累计趋势[\s\S]*data-action="focusMonthPoint"/], ['year', /年度 × 测点累计趋势[\s\S]*data-action="focusYearPoint"/], ['distribution', /时段分布[\s\S]*不进入点位累计/], ['overview', /每月超温测点数[\s\S]*测点超温时长排行/]]) {
    await t.click('analysisView', view);
    assert.match(t.elements.get('#ot-analysis-view').innerHTML, expected);
    assert.equal(content.innerHTML, html, 'switching the chart does not replace the backup table DOM');
  }
  assert.equal(t.calls.length, 2, 'chart switching and comparison selections do not request new data');
}

console.log('ok - import activation, refresh guards, chart priority, folded management, secondary views, and shared overlap evidence');
