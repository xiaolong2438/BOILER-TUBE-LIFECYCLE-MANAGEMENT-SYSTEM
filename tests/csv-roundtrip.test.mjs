import test from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('../assets/app/app-v7.9.js', import.meta.url), 'utf8');
function functionSource(name) {
  const rest = app.slice(app.indexOf('function ' + name + '('));
  if(rest.split('\n')[0].trimEnd().endsWith('}')) return rest.split('\n')[0];
  return rest.slice(0, /^}/m.exec(rest).index + 1);
}
function harness() {
  let exported;
  let imported;
  const toasts = [];
  const ctx = vm.createContext({
    console: { error() {} }, Date,
    userDB: { events: [], replacements: [] },
    EVENT_CSV_COLUMNS: ['数据分类', '炉号', '日期', '管段编码', '规格', '材质', '厚度(mm)', '硬度(HB)', '事件类型/更换原因', '关联新管码', '详细描述/结论'],
    getBatchBoilerFilter: () => 'all', getDmSysFilter: () => [], getDmCodeQuery: () => '', getDmTypeFilter: () => '',
    getDmDateFilter: () => ({}), dmDateInScope: () => true, dmTypeInScope: () => true, dmRowInScope: () => true,
    eventBoiler: event => event.boiler, replacementBoiler: record => record.boiler,
    downloadBlob: (_filename, content) => { exported = content; },
    showToast: (message, type) => toasts.push({ message, type }),
    importLifecycleRows(rows) {
      imported = JSON.parse(JSON.stringify(rows));
      return { importedEvents: rows.length - 1, importedReplacements: 0, skippedDuplicates: 0 };
    },
    FileReader: class {
      readAsText(file) { this.onload({ target: { result: file.content } }); }
    }
  });
  for(const name of ['csvEscape', 'parseCSVLine', 'parseCSVRows', 'exportCSV', 'importCSV']) {
    if(app.includes('function ' + name + '(')) vm.runInContext(functionSource(name), ctx);
  }
  const readCSV = content => ctx.importCSV({ target: { files: [{ name: '合成测试.csv', content }], value: 'selected' } });
  return { ctx, readCSV, exported: () => exported, imported: () => imported, toasts };
}

test('CSV导出再导入保留引号、逗号、换行及空行描述，不拆坏记录', () => {
  const h = harness();
  const desc = '第一行：测厚6.2mm，含逗号,与"引号"\r\n\r\n第二行：待复查\n第三行';
  h.ctx.userDB.events.push({ boiler: '1', code: '1G-SLB-WB-F000-R001-Q', date: '2026-04-15',
    spec: 'Φ63.5×7.5', material: '', thickness: '6.2', hardness: '', type: '测厚', desc });
  h.ctx.exportCSV();
  h.readCSV(h.exported());
  assert.equal(h.imported().length, 2, '一条多行描述仍应只导入一条记录');
  assert.equal(h.imported()[1][10], desc);
  assert.equal(h.imported()[1].length, 16);
});

test('未闭合引号的CSV不会把截断数据导入台账', () => {
  const h = harness();
  h.readCSV('数据分类,炉号,日期,管段编码,详细描述/结论\r\n事件,1,2026-04-15,1G-SLB-WB-F000-R001-Q,"未闭合描述');
  assert.equal(h.imported(), undefined);
  assert.ok(h.toasts.some(toast => toast.type === 'error'));
});
