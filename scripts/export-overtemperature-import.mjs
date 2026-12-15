/* 导出超温模块内置 iplat 基线，生成可直接导入共享库的表格。
 *
 * 用法：node scripts/export-overtemperature-import.mjs
 * 输出：exports/overtemperature-import/
 *
 * 数据来源：assets/app/overtemperature-iplat-seed-v1.js（只读，不修改）。
 * 本脚本只生成文件，不连接、不写入任何线上数据库。
 */
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'exports', 'overtemperature-import');
const require = createRequire(import.meta.url);

const seed = require(resolve(root, 'assets/app/overtemperature-iplat-seed-v1.js'));
const snapshot = seed.getSnapshot();

/* 导入解析器按浏览器全局变量导出，这里用 vm 取出纯函数做校验。 */
const importBox = { console };
vm.createContext(importBox);
vm.runInContext(
  (await import('node:fs')).readFileSync(resolve(root, 'assets/app/overtemperature-import-v1.js'), 'utf8'),
  importBox
);
const parser = importBox.BTOvertemperatureImport;

/* 与 overtemperature-core 的 parseTime 一致：无时区时按北京时间 UTC+8 解析。 */
function parseTime(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
  if (!m) return null;
  let offset = 480;
  if (m[8] === 'Z') offset = 0;
  else if (m[8]) {
    const z = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8]);
    offset = (+z[2] * 60 + +z[3]) * (z[1] === '-' ? -1 : 1);
  }
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0), m[7] ? +(m[7] + '00').slice(0, 3) : 0);
  return ms - offset * 60000;
}

const pad = (v, n = 2) => String(v).padStart(n, '0');
function beijing(ms) {
  const d = new Date(ms + 8 * 3600000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
const cell = value => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
};
const toCsv = (headers, rows) =>
  '\uFEFF' + [headers, ...rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';

const configOf = new Map(snapshot.configs.map(config => [config.pointId, config]));

/* 1. 测点台账：列名使用导入解析器已接受的别名。 */
const pointHeaders = ['机组', 'DCS Tag', '测点名称', '测量类型', '安装位置', '温度限值(℃)', '限值依据', '启用状态', '系统码', '测点分组', '管屏', '投产日期'];
const pointRows = snapshot.points.map(point => {
  const config = configOf.get(point.id) || {};
  return [
    point.unit, point.tag, point.name, point.measurementType, point.location || '',
    config.limitC ?? '', config.limitBasis || '', point.active === false ? '停用' : '启用',
    point.system || '', point.group || '', point.panel || '',
    point.commissionedAt ? beijing(point.commissionedAt).slice(0, 10) : ''
  ];
});

/* 2. 超温区间明细：总时长按秒写入，班组和均值从来源备注还原。 */
const recordHeaders = ['点位', '描述', '限值(℃)', '最值', '总时长(秒)', '开始时间', '结束时间', '班组', '均值', '越限类型'];
const pointById = new Map(snapshot.points.map(point => [point.id, point]));
const recordRows = snapshot.records.map(record => {
  const point = pointById.get(record.pointId) || {};
  const config = configOf.get(record.pointId) || {};
  const shift = /班组：([^｜]+)/.exec(record.note || '');
  const mean = /均值：([\d.]+)℃/.exec(record.note || '');
  return [
    point.tag || '', point.name || '', config.limitC ?? '', record.temperatureC,
    Math.round((record.endAt - record.startAt) / 1000),
    beijing(record.startAt), beijing(record.endAt),
    shift ? shift[1] : '', mean ? mean[1] : '', '越高限'
  ];
});

/* 3. 无损快照：保留映射区域、覆盖管排与来源标识，便于审计和恢复。 */
const jsonSnapshot = {
  meta: snapshot.meta,
  exportedAt: new Date().toISOString(),
  counts: { points: snapshot.points.length, configs: snapshot.configs.length, records: snapshot.records.length },
  points: snapshot.points,
  configs: snapshot.configs,
  records: snapshot.records
};

/* 4. 用真实解析器回放，确认每个文件都能被页面直接导入。 */
const pointCheck = parser.normalizePointMatrix([pointHeaders, ...pointRows], parseTime);
const recordCheck = parser.normalizeReportMatrix([recordHeaders, ...recordRows], parseTime);

/* 5. 按导入页的真实逻辑演练：CSV 建点 → 逐条记录匹配限值与配置边界。 */
const coreBox = { console };
vm.createContext(coreBox);
const fs = await import('node:fs');
vm.runInContext(fs.readFileSync(resolve(root, 'assets/app/assistant-core-v1.js'), 'utf8'), coreBox);
vm.runInContext(fs.readFileSync(resolve(root, 'assets/app/overtemperature-core-v1.js'), 'utf8'), coreBox);
const core = coreBox.BTOvertemperatureCore;

const importedPoints = pointCheck.items.map((item, index) => ({
  id: 'import-' + index, unit: item.unit, tag: item.tag, name: item.name,
  measurementType: item.measurementType, location: item.location, panel: item.panel || '', active: item.active
}));
const importedConfigs = pointCheck.items
  .filter(item => item.limitC !== null)
  .map((item, index) => ({
    id: 'import-cfg-' + index, pointId: 'import-' + pointCheck.items.indexOf(item),
    revision: 1, effectiveFrom: core.parseTime('2000-01-01T00:00:00'),
    limitC: item.limitC, limitBasis: item.limitBasis, mappingConfirmed: false, mappingBasis: '', regions: []
  }));
const pointsByTag = Object.fromEntries(importedPoints.map(point => [point.unit + '|' + String(point.tag).toUpperCase(), point]));
const recordSimulation = parser.evaluateReport(recordCheck.items, {
  core,
  now: Date.now(),
  autoCreate: false,
  pointsByTag,
  configsFor: pointId => importedConfigs.filter(config => config.pointId === pointId)
});

mkdirSync(outDir, { recursive: true });
writeFileSync(resolve(outDir, '01-测点台账.csv'), toCsv(pointHeaders, pointRows), 'utf8');
writeFileSync(resolve(outDir, '02-超温区间明细.csv'), toCsv(recordHeaders, recordRows), 'utf8');
const supplements = new Map();
for (const [index, record] of snapshot.records.entries()) {
  const match = /^AFOL0203 补录 (\d{4}-\d{2})｜/.exec(record.note || '');
  if (!match) continue;
  const row = recordRows[index];
  const unit = /^DCS([12])_/.exec(row[0]);
  if (!unit) throw new Error('补录事件未匹配机组');
  const file = `补录-${match[1]}-${unit[1]}号机.csv`;
  if (!supplements.has(file)) supplements.set(file, []);
  supplements.get(file).push(row);
}
for (const [file, rows] of supplements) {
  writeFileSync(resolve(outDir, file), toCsv(recordHeaders, rows), 'utf8');
}
writeFileSync(resolve(outDir, '超温数据快照.json'), JSON.stringify(jsonSnapshot, null, 2), 'utf8');

const pointErrors = pointCheck.errors.length;
const recordErrors = recordCheck.errors.length;
const sim = recordSimulation.summary;
const report = `# 超温数据导出与校验

- 导出时间：${new Date().toISOString()}
- 数据源：iplat_hourly 预置基线（${snapshot.meta.monthRange}，快照 ${snapshot.meta.capturedDate}）
- 测点：${snapshot.points.length} 个，其中有限值 ${snapshot.points.filter(p => (configOf.get(p.id) || {}).limitC != null).length} 个、受热面已映射 ${snapshot.configs.filter(c => c.mappingConfirmed).length} 个
- 超温区间：${snapshot.records.length} 条，全部为已核定人工区间
- 测点台账解析错误：${pointErrors}
- 超温区间解析错误：${recordErrors}

## 完整导入演练

先按 CSV 建 ${importedPoints.length} 个测点，再逐条匹配 ${recordCheck.items.length} 条超温区间：

- 可导入：${sim.ok}
- 重复跳过：${sim.duplicate}
- 需处理：${sim.error}

${pointErrors || recordErrors || sim.error ? '存在需处理的行，见下方明细。\n' : '两个文件均可被现有导入流程完整识别，且所有区间都能匹配到有效限值配置。\n'}
${pointCheck.errors.slice(0, 20).map(e => '- 测点第 ' + e.row + ' 行：' + e.messages.join('；')).join('\n')}
${recordCheck.errors.slice(0, 20).map(e => '- 记录第 ' + e.row + ' 行：' + e.messages.join('；')).join('\n')}
${recordSimulation.rows.filter(row => !row.importable).slice(0, 20).map(row => '- 记录第 ' + row.item.row + ' 行：' + row.messages.join('；')).join('\n')}
`;
writeFileSync(resolve(outDir, '校验结果.md'), report, 'utf8');

console.log(JSON.stringify({
  outDir,
  points: pointRows.length,
  records: recordRows.length,
  pointErrors,
  recordErrors,
  simulation: sim,
  mappedPoints: snapshot.configs.filter(c => c.mappingConfirmed).length
}, null, 2));
