import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
const start = app.indexOf('function changeAnalysisPipeType(');
const end = app.indexOf('\nasync function runAIAnalysis(', start);
assert.ok(start >= 0 && end > start);

const historical = '1G-SLB-WB-F000-R003-Q001';
const canonical = '1G-SLB-WB-F000-R003-Q';
const otherTube = '1G-SLB-WB-F000-R004-Q';
const renders = [];
const analyses = [];
const boxes = Object.fromEntries(['searchResult', 'lcContent'].map(id => [id, {
  heading: canonical + ' 本地录入',
  innerHTML: 'original profile',
  querySelector() { return { textContent: this.heading }; }
}]));
const input = { value: historical };
const result = Promise.resolve('analysis complete');
const ctx = vm.createContext({
  window: {},
  document: { getElementById(id) { return id === 'ai-custom-target' ? input : boxes[id]; } },
  // The identity layer is covered separately by tube-part-identity.test.mjs.
  normalizedTubeCode: value => String(value).replace(/([QW])\d+$/, '$1'),
  parseTubeCode: () => null,
  buildTubeProfileHTML(code, options) { renders.push({ code, ...options }); return options.pipeType; },
  renderDashboardWarnings() {},
  runAIAnalysis(code, pipeType) { analyses.push({ code, pipeType }); return result; }
});
vm.runInContext(app.slice(start, end), ctx);
const selectedPipeType = app.split('\n').find(line => line.startsWith('function selectedTubePipeType('));
vm.runInContext(selectedPipeType, ctx);

assert.equal(ctx.changeAnalysisPipeType('bend'), result, 'preserve the analysis promise');
assert.equal(boxes.searchResult.innerHTML, 'bend', 'historical suffix must refresh canonical search detail');
assert.equal(boxes.lcContent.innerHTML, 'bend', 'the same physical tube must refresh lifecycle detail');
assert.equal(ctx.window.__tubePipeTypes[historical], 'bend');
assert.equal(ctx.window.__tubePipeTypes[canonical], 'bend', 'reopening a canonical code must retain the choice');
assert.deepEqual(renders.map(row => row.context), ['search', 'lifecycle']);
assert.deepEqual(analyses, [{ code: historical, pipeType: 'bend' }]);

input.value = canonical;
boxes.lcContent.heading = otherTube + ' 本地录入';
boxes.lcContent.innerHTML = 'other tube profile';
ctx.changeAnalysisPipeType('straight');
assert.equal(boxes.searchResult.innerHTML, 'straight');
assert.equal(boxes.lcContent.innerHTML, 'other tube profile', 'a different tube must keep its own profile');
assert.equal(ctx.window.__tubePipeTypes[canonical], 'straight');
assert.equal(ctx.selectedTubePipeType(historical), 'straight', 'historical aliases must use the latest canonical preference');
assert.equal(ctx.selectedTubePipeType(canonical), 'straight');

console.log('ok - pipe-type changes refresh equivalent historical/canonical details and preserve other tubes');
