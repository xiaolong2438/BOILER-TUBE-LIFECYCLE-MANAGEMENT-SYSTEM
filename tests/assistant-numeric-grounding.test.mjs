import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
require('../assets/app/assistant-core-v1.js');
const A = require('../assets/app/assistant-analysis-v1.js');
const spec = { kind:'trend', metric:'thickness', dimension:'month', filters:{ unit:'1', sys:'SLB', dateFrom:'2025-01-01', dateTo:'2026-01-01' } };
const evidence = (metrics = [{ label:'当前壁厚', value:'7.1mm' }, { label:'硬度', value:'180HB' }, { label:'已登记时长', value:'2小时' }]) =>
  A.buildEvidence('查看壁厚趋势', spec, { sampleSize:3, metrics, insights:[] });
const parse = (insights, extra = {}, facts = evidence()) => A.parseModelAnalysis(JSON.stringify({ insights, ...extra }), facts);

test('a grounded measurement cannot validate an invented lifetime in the same insight', () => {
  const result = parse(['实测壁厚7.1mm，剩余寿命为99999小时。']);
  assert.equal(result.ok, false);
  assert.equal(result.dropped, 1);
  assert.equal(A.isGrounded('壁厚7.1mm，寿命99999小时', { '7.1':true }), false);
});

test('numeric matching preserves precision, units and percentage meaning', () => {
  assert.equal(parse(['实测壁厚7.1mm，硬度180HB。']).ok, true);
  for (const line of ['实测壁厚7mm。', '实测壁厚7.12mm。', '实测壁厚.71mm。', '实测壁厚180mm。', '硬度7.1HB。', '已登记7.1小时。', '减薄率7.1%。', '壁厚7.1英寸。', '壁厚7.1inch。', '减薄速率7.1mm/h。']) {
    assert.equal(parse([line]).ok, false, line);
  }
  const facts = evidence([{ label:'壁厚', value:'7.1mm' }, { label:'置信度', value:'0.082' }, { label:'样本数', value:'3条' }]);
  assert.equal(parse(['壁厚0.71厘米。'], {}, facts).ok, true);
  assert.equal(parse(['置信度8.2%。'], {}, facts).ok, true);
  assert.equal(parse(['置信度0.082%。'], {}, facts).ok, false);
  const arbitraryCounts = evidence([{ label:'未识别的聚合指标', value:'7.1' }]);
  assert.equal(parse(['壁厚7.1mm。'], {}, arbitraryCounts).ok, false, 'unknown metric labels do not inherit the thickness chart unit');
});

test('alternative numeric forms and incompatible hardness/temperature units fail closed', () => {
  for (const line of ['壁厚7.1mm，寿命９９９９９小时。', '壁厚7.1mm，寿命九万九千九百九十九小时。', '壁厚7.1mm，置信度百分之九十九。', '壁厚7.1mm，RUL99999。']) {
    assert.equal(parse([line]).ok, false, line);
  }
  const facts = evidence([{ label:'壁温', value:'600℃' }, { label:'硬度', value:'180HV' }, { label:'减薄速率', value:'0.1mm/年' }]);
  assert.equal(parse(['壁温600°F。'], {}, facts).ok, false);
  assert.equal(parse(['硬度180HRC。'], {}, facts).ok, false);
  assert.equal(parse(['减薄速率0.1mm/小时。'], {}, facts).ok, false);
  assert.equal(parse(['减薄速率0.1mm/y。'], {}, facts).ok, true);
});

test('number-only counts and pipe-code digits cannot endorse measurement claims', () => {
  const facts = evidence([{ label:'样本数', value:'7条' }]);
  assert.equal(parse(['壁厚7mm。'], {}, facts).ok, false);
  const audit = A.auditNumericClaims('壁厚7mm，硬度1HB，寿命3小时。', '对象1G-SLB-WB-F000-R007-Q003，样本7条，检查1次，范围3组。');
  assert.equal(audit.ok, false);
  assert.ok(audit.count >= 3);
});

test('numeric title and advice are checked while qualitative advice remains available', () => {
  const result = parse(['实测壁厚7.1mm。'], { title:'剩余99999小时', advice:'建议寿命达到99999小时再复测。' });
  assert.equal(result.ok, true);
  assert.equal(result.title, '');
  assert.equal(result.advice, '');
  assert.equal(parse(['实测壁厚7.1mm。'], { advice:'对低值段安排复测，核对原始记录。' }).advice, '对低值段安排复测，核对原始记录。');
  assert.equal(parse(['建议对低值段安排复测。']).ok, false, 'numeric-insight contract is preserved');
});

test('audit represents insufficient evidence and missing numeric claims without claiming success', () => {
  const insufficient = A.auditNumericClaims('壁厚7.1mm。', '实测壁厚7.1mm。');
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.skipped, true);
  assert.equal(insufficient.status, 'unknown');
  const qualitative = A.auditNumericClaims('建议核对原始检测记录。', '壁厚7.1mm，硬度180HB，时长2小时。');
  assert.equal(qualitative.ok, false);
  assert.equal(qualitative.status, 'not_applicable');
});

test('report audit does not round evidence into unrelated integers or silently change units', () => {
  const source = '壁厚7.12mm，硬度180HB，时长2小时，置信度82%。';
  const good = A.auditNumericClaims('壁厚7.12mm，硬度180HB，时长120分钟，置信度82%。', source);
  assert.equal(good.ok, true);
  const bad = A.auditNumericClaims('壁厚7mm，硬度7.12HB，时长180小时，置信度0.82%。', source);
  assert.equal(bad.ok, false);
  assert.equal(bad.count, 4);
});

test('calendar claims use explicit evidence dates instead of an unrestricted year whitelist', () => {
  const source = '2025年实测壁厚7.1mm，硬度180HB，时长2小时。';
  assert.equal(A.auditNumericClaims('2025年实测壁厚7.1mm。', source).ok, true);
  const result = A.auditNumericClaims('预计2099年触阈，壁厚7.1mm。', source);
  assert.equal(result.ok, false);
  assert.ok(result.examples.includes('2099'));
  assert.equal(A.auditNumericClaims('预计2029.5年触阈，壁厚7.1mm。', source + '触阈年份2029.5。').ok, true);
});

test('evidence facts expose aggregate identifiers, unit and scope without raw rows', () => {
  const facts = evidence();
  assert.ok(facts.facts.some(item => item.unit === 'mm' && item.value === 7.1));
  assert.ok(facts.facts.every(item => item.id && item.scopeId === 'analysis'));
  assert.equal(facts.payload.scope.dateFrom, '2025-01-01');
  assert.equal(facts.payload.scope.unit, '1');
  assert.equal(facts.payload.rows, undefined);
  assert.equal(parse(['1号炉壁厚7.1mm。'], {}, facts).ok, true);
  assert.equal(parse(['2号炉壁厚7.1mm。'], {}, facts).ok, false);
});

test('audit UI reports unknown, qualitative and matched states without an unqualified pass claim', () => {
  const source = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('function auditLLMText('), source.indexOf('function prependLLMNotice('));
  const sandbox = { window:{} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const unavailable = sandbox.auditLLMText('壁厚7.1mm', '壁厚7.1mm');
  assert.equal(unavailable.status, 'unknown');
  assert.match(sandbox.auditLLMNotice(unavailable), /未完成|不能认定/);
  assert.doesNotMatch(sandbox.auditLLMNotice(unavailable), /校验.*通过/);
  sandbox.window.BTAssistantAnalysis = A;
  const matched = sandbox.auditLLMText('壁厚7.1mm，硬度180HB，时长2小时', '壁厚7.1mm，硬度180HB，时长2小时');
  assert.equal(matched.ok, true);
  assert.match(sandbox.auditLLMNotice(matched), /不证明/);
  const qualitative = sandbox.auditLLMText('建议复测', '壁厚7.1mm，硬度180HB，时长2小时');
  assert.match(sandbox.auditLLMNotice(qualitative), /没有可检验/);
});

function reportCaller(audit) {
  const source = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
  const statuses = [], notices = [], visibility = [];
  const target = { thermalText:'isolated synthetic evidence' };
  const prompt = { value:'isolated synthetic question' }, report = { textContent:'' };
  const sandbox = {
    window:{ __activeTubeAnalysis:target },
    document:{ getElementById:id => id === 'llm-prompt' ? prompt : report },
    setLLMStatus:(text, tone) => statuses.push({ text, tone }),
    prependLLMNotice:(text, tone) => notices.push({ text, tone }),
    setAIVisibilityStatus:(text, tone) => visibility.push({ text, tone }),
    renderLLMResult() {},
    buildTrendAnalysisPrompt:() => 'isolated synthetic prompt',
    callLLMChatCompletions:async () => 'isolated synthetic report',
    formatLLMError:error => { throw error; }
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf('function auditLLMText('), source.indexOf('function prependLLMNotice(')), sandbox);
  sandbox.auditLLMText = () => audit;
  vm.runInContext(source.slice(source.indexOf('async function runLLMAnalysis('), source.indexOf('async function runWarningTrendAnalysis(')), sandbox);
  vm.runInContext(source.slice(source.indexOf('async function runDeepAIAnalysisFromTrend('), source.indexOf('function scrollToAIResults(')), sandbox);
  return { sandbox, target, statuses, notices, visibility, report };
}

test('report callers visibly keep unknown/skipped audits pending instead of showing success', async () => {
  const unknown = { ok:false, status:'unknown', skipped:true, count:0, examples:[], reason:'insufficient_evidence' };
  const general = reportCaller(unknown);
  await general.sandbox.runLLMAnalysis();
  assert.equal(general.statuses.at(-1).tone, 'warn');
  assert.match(general.statuses.at(-1).text, /校验未完成/);
  assert.equal(general.notices.at(-1).tone, 'warn');
  assert.doesNotMatch(JSON.stringify(general.statuses), /校验通过/);

  const tube = reportCaller(unknown);
  await tube.sandbox.runDeepAIAnalysisFromTrend(tube.target);
  assert.equal(tube.notices.at(-1).tone, 'warn');
  assert.equal(tube.statuses.at(-1).tone, 'warn');
  assert.equal(tube.visibility.at(-1).tone, 'warn');
  assert.match(tube.report.textContent, /校验未完成/);
  assert.doesNotMatch(JSON.stringify(tube.statuses), /校验通过/);
});

test('report callers treat qualitative not-applicable audits neutrally', async () => {
  const notApplicable = { ok:false, status:'not_applicable', skipped:true, count:0, examples:[] };
  const general = reportCaller(notApplicable);
  await general.sandbox.runLLMAnalysis();
  assert.equal(general.statuses.at(-1).tone, 'info');
  assert.match(general.statuses.at(-1).text, /没有可检验/);
  assert.equal(general.notices.length, 0);

  const tube = reportCaller(notApplicable);
  await tube.sandbox.runDeepAIAnalysisFromTrend(tube.target);
  assert.equal(tube.statuses.at(-1).tone, 'info');
  assert.match(tube.report.textContent, /没有可检验/);
  assert.equal(tube.notices.length, 0);
});
