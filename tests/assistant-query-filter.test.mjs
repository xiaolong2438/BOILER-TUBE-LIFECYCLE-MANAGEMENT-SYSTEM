import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const coreSource = readFileSync(new URL('../assets/app/assistant-core-v1.js', import.meta.url), 'utf8');
const wiringSource = readFileSync(new URL('../assets/app/assistant-v1.js', import.meta.url), 'utf8');

function boot(data = {}, scope = 'all', filterGroup = false) {
  let mounted;
  const downloads = [];
  const sandbox = {
    console, setTimeout, clearTimeout,
    document: {
      readyState: 'loading', addEventListener() {},
      getElementById(id) { return id === 'dm-batch-boiler' && !filterGroup ? { value: scope } : {}; }
    },
    BTAssistantUI: {
      mount(options) {
        mounted = options;
        return { render() {}, setBusy() {} };
      }
    },
    collectAssistantSnapshot() {
      return { events: [], replacements: [], materialLibrary: [], warnings: [], overdueRows: [], ledgerRows: [], ...data };
    },
    downloadBlob(name, content) { downloads.push({ name, content }); }
  };
  if (filterGroup) sandbox.getBatchBoilerFilter = () => scope;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(coreSource, sandbox);
  vm.runInContext(wiringSource, sandbox);
  sandbox.BTAssistant.mount();
  return {
    send: sandbox.BTAssistant.send,
    last: () => mounted.state().messages.at(-1),
    downloads
  };
}

const event = (code, extra = {}) => ({ code, date: '2026-01-01', type: '测厚', thickness: '5', ...extra });

{
  const h = boot({ events: [event('1G-GGRQ-GQ-L001-F001-Q'), event('2G-GGRQ-GQ-L001-F001-Q')] });
  h.send('查询1号炉的测厚记录');
  assert.equal(h.last().operation?.metrics[0].value, '1', '按机组查询必须匹配现行 1G- 编码');
  assert.match(h.last().operation.summaryText, /1G-GGRQ/);
  assert.doesNotMatch(h.last().operation.summaryText, /2G-GGRQ/);
}

{
  const h = boot({ events: [event('1G-SLB-WB-F000-R001-Q'), event('1G-SLB-WB-B000-R001-Q')] });
  h.send('查询水冷壁前墙的测厚记录');
  assert.equal(h.last().operation?.metrics[0].value, '1', '墙位在编码的位置段，不是部件 WB 段');
  assert.match(h.last().operation.summaryText, /F000/);
  assert.doesNotMatch(h.last().operation.summaryText, /B000/);
}

{
  const h = boot({ replacements: [
    { oldCode: '1G-GGRQ-GQ-L001-F001-Q', newCode: '1G-GGRQ-GQ-L001-F002-Q', date: '2026-01-01' },
    { oldCode: '2G-GGRQ-GQ-L001-F001-Q', newCode: '2G-GGRQ-GQ-L001-F002-Q', date: '2026-01-01' }
  ] });
  h.send('查询1号炉的更换记录');
  assert.equal(h.last().operation?.metrics[0].value, '1', '更换查询必须使用现行机组前缀');
}

{
  const h = boot({ warnings: [
    { code: '1G-GGRQ-GQ-L001-F001-Q', level: 'HIGH', text: '合成预警1' },
    { code: '2G-GGRQ-GQ-L001-F001-Q', level: 'HIGH', text: '合成预警2' }
  ] });
  h.send('查询1号炉有哪些预警');
  assert.equal(h.last().operation?.metrics[0].value, '1', '预警查询必须使用现行机组前缀');
}

for (const question of ['查询壁厚小于6的测厚记录', '查询壁厚大于4的测厚记录']) {
  const h = boot({ events: ['', ' ', null, undefined, '未知', 'Infinity', '5'].map((thickness, index) =>
    event(`1G-GGRQ-GQ-L001-F00${index + 1}-Q`, { thickness })) });
  h.send(question);
  assert.equal(h.last().operation?.metrics[0].value, '1', '带厚度范围的查询只能包含有效实测值');
  assert.match(h.last().operation.summaryText, /F007/);
}

{
  const h = boot({ events: [event('1G-GGRQ-GQ-L001-F001-Q'), event('2G-GGRQ-GQ-L001-F001-Q')] }, '1');
  h.send('导出当前机组数据');
  assert.equal(h.downloads.length, 1);
  assert.match(h.downloads[0].content, /1G-GGRQ/);
  assert.doesNotMatch(h.downloads[0].content, /2G-GGRQ/, '当前机组导出不能混入其他机组');
}

for (const scope of ['1', '2', 'all']) {
  // The actual page uses a button group DIV with no value, not a SELECT.
  const h = boot({ events: [event('1G-GGRQ-GQ-L001-F001-Q'), event('2G-GGRQ-GQ-L001-F001-Q')] }, scope, true);
  h.send('导出当前机组数据');
  assert.equal(h.downloads.length, 1);
  for (const unit of ['1', '2']) {
    assert.equal(h.downloads[0].content.includes(unit + 'G-GGRQ'), scope === 'all' || scope === unit,
      '真实按钮组的导出范围必须复用应用筛选状态：' + scope);
  }
}

{
  const h = boot({ overdueRows: [
    { code: '1G-GGRQ-GQ-L001-F001-Q', boiler: '1', hasRecord: true, lastDate: '2024-01-01', yearsSince: 2 },
    { code: '1G-GGRQ-GQ-L001-F002-Q', boiler: '1', hasRecord: true, lastDate: '2014-01-01', yearsSince: 12 },
    { code: '1G-GGRQ-GQ-L001-F003-Q', boiler: '1', hasRecord: false, lastDate: '', yearsSince: null },
    { code: '1G-GGRQ-GQ-L001-F004-Q', boiler: '1', hasRecord: true, lastDate: '', yearsSince: null }
  ] });
  h.send('查询超过10年没检查的管段');
  assert.equal(h.last().operation?.metrics[0].value, '2', '年限筛选使用真实 yearsSince，并单列未见记录的管段');
  assert.match(h.last().operation.summaryText, /F002-Q[^\n]*12/);
  assert.match(h.last().operation.summaryText, /F003-Q[^\n]*无记录[^\n]*-/);
  assert.doesNotMatch(h.last().operation.summaryText, /F001|F004|undefined/);
  h.send('查询从未检查过的管段');
  assert.equal(h.last().operation?.metrics[0].value, '1', '有检查记录但缺日期，不等于从未检查');
  assert.match(h.last().operation.summaryText, /F003-Q/);
}

console.log('ok - assistant query/export scope, position, measured-thickness and inspection-age filters');
