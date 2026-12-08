import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
function functionSource(name) {
  const start = app.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  const rest = app.slice(start);
  const end = /^}/m.exec(rest);
  return rest.slice(0, end.index + 1);
}
function harness() {
  const inputs = Object.fromEntries(Object.entries({
    'dm-boiler': '1', 'dm-code': '1G-SLB-WB-F000-R001-Q', 'dm-spec': '', 'dm-material': '',
    'dm-thickness': '6', 'dm-hardness': '', 'dm-type': '测厚', 'dm-date': '2026-04-15', 'dm-desc': '合成测试记录',
    'dm-rep-boiler': '1', 'dm-oldcode': '1G-SLB-WB-F000-R001-Q', 'dm-newcode': '1G-SLB-WB-F000-R001-Q',
    'dm-reason': '合成测试更换', 'dm-rep-date': '2026-04-15'
  }).map(([key, value]) => [key, { value }]));
  const ctx = vm.createContext({
    Date: class extends Date { static now() { return 1000; } },
    userDB: { events: [], replacements: [] },
    normalizedTubeCode: value => value, getBoilerFromCode: value => String(value)[0], normalizeCodeDirection: () => null,
    document: { getElementById: id => inputs[id] },
    saveDB() {}, mlog() {}, showToast() {}, confirm: () => true
  });
  for(const name of ['nextTubeRecordTimestamp', 'addUserEvent', 'addReplacement', 'deleteEvent']) {
    if(name === 'nextTubeRecordTimestamp' && !app.includes('function ' + name + '(')) continue;
    // deleteEvent is intentionally a one-line function in the application.
    const source = name === 'deleteEvent' ? app.slice(app.indexOf('function deleteEvent(')).split('\n')[0] : functionSource(name);
    vm.runInContext(source, ctx);
  }
  return ctx;
}

test('更换登记自动生成的事件身份唯一，删除一条不会删除另一条', () => {
  const ctx = harness();
  ctx.addReplacement();
  const [retired, installed] = ctx.userDB.events;
  assert.notEqual(retired.ts, installed.ts, '同一毫秒内生成的报废与投运事件不能共用身份');
  ctx.deleteEvent(retired.ts);
  assert.equal(ctx.userDB.events.length, 1);
  assert.equal(ctx.userDB.events[0].type, '安装投运');
});

test('连续录入及系统时钟回拨时仍产生唯一身份', () => {
  const ctx = harness();
  ctx.userDB.events.push({ ts: 5000.2, code: 'SYNTHETIC-OLD' });
  ctx.addUserEvent();
  ctx.document.getElementById('dm-code').value = '1G-SLB-WB-F000-R002-Q';
  ctx.document.getElementById('dm-desc').value = '第二条合成测试记录';
  ctx.addUserEvent();
  ctx.addReplacement();
  const ids = [...ctx.userDB.events, ...ctx.userDB.replacements].map(record => record.ts);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.slice(1).every(id => id > 5000.2));
});
