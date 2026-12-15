/* 超温纯领域层。无 DOM、网络、存储依赖；先以 side-effect 加载 assistant-core-v1.js。
 * 时间/配置/统计窗口统一 [start, end)，observation 为时点；null 不代表正常。
 * 所有温度/区间均来自人工记录，绝不从峰值推断持续时间。
 */
(function (root) {
  'use strict';
  var Assistant = root.BTAssistantCore || (typeof globalThis !== 'undefined' && globalThis.BTAssistantCore);
  if (!Assistant || typeof Assistant.canonicalTubeCode !== 'function' || typeof Assistant.validateTubeCode !== 'function') {
    throw new Error('BTOvertemperatureCore requires BTAssistantCore to be loaded first');
  }

  // app-v7.9.js matrix 的镜像；仅去掉 spec/mat/badge。测试直接提取主源码防漂移。
  var MATRIX = [
    { name:'水冷壁-前墙', sys:'SLB', comp:'WB', pos:'F000', dirs:['R','L'], tMax:192 },
    { name:'水冷壁-后墙', sys:'SLB', comp:'WB', pos:'B000', dirs:['R','L'], tMax:192 },
    { name:'水冷壁-左墙（B侧）', sys:'SLB', comp:'WB', pos:'L000', dirs:['F','B'], tMax:169 },
    { name:'水冷壁-右墙（A侧）', sys:'SLB', comp:'WB', pos:'R000', dirs:['F','B'], tMax:169 },
    { name:'冷灰斗-前坡', sys:'SLB', comp:'LHD', pos:'F000', dirs:['L','R'], tMax:96 },
    { name:'冷灰斗-后坡', sys:'SLB', comp:'LHD', pos:'B000', dirs:['L','R'], tMax:96 },
    { name:'燃烧器区域', sys:'SLB', comp:'RSQ', special:'rsq', corners:[1,4], layers:['A','B','C','D','E','F'], nozzles:[1,8] },
    { name:'全大屏过热器', sys:'DPGRQ', comp:'GQ', posLetters:['L','R'], pMax:6, pos2Letters:['F','B'], p2Max:4, dirs:['F','B'], tMax:14, loopPairing:true },
    { name:'后屏过热器', sys:'PSGRQ', comp:'GQ', posLetters:['L','R'], pMax:21, dirs:['F','B'], tMax:13, loopPairing:true },
    { name:'高温过热器', sys:'GGRQ', comp:'GQ', posLetters:['L','R'], pMax:32, dirs:['F','B'], tMax:12, loopPairing:true },
    { name:'高温过热器出口集箱侧蛇形管', sys:'GGRQ', comp:'EXOUT', posLetters:['L','R'], pMax:32, pos2Letters:['B'], p2Max:24, dirs:['U','D'], tubeOptional:true, dualDir:true, segSuffix:'SQ', dirLabels:{U:'蛇形管上部', D:'蛇形管下部'} },
    { name:'高温过热器进口集箱侧蛇形管', sys:'GGRQ', comp:'EXIN', posLetters:['L','R'], pMax:32, pos2Letters:['F'], p2Max:24, dirs:['U','D'], tubeOptional:true, dualDir:true, segSuffix:'SQ', dirLabels:{U:'蛇形管上部', D:'蛇形管下部'} },
    { name:'高温再热器', sys:'GZRQ', comp:'GQ', posLetters:['L','R'], pMax:64, dirs:['F','B'], tMax:7, loopPairing:true },
    { name:'低温过热器', sys:'DGRQ', comp:'GQ', spaces:[1,5], posLetters:['L','R'], pMax:112, dirs:['D','U'], tMax:5 },
    { name:'低温再热器', sys:'DZRQ', comp:'GQ', spaces:[1,6], posLetters:['L','R'], pMax:112, dirs:['D','U'], tMax:6, tubeOptional:true },
    { name:'省煤器蛇形管', sys:'SMQ', comp:'SG', posLetters:['L','R'], pMax:124, dirs:['U','D'], tMax:3, dualDir:true, dirLabels:{U:'上组（圈号1~3）', D:'下组（圈号1~3）'} },
    { name:'省煤器吊挂管', sys:'SMQ', comp:'SG', label:'省煤器直管', posLetters:['L','R'], pMax:56, dirs:['F'], tMax:2, dirLabels:{F:'前/后排（001前 002后）'} }
  ];
  function freeze(value) {
    if (value && typeof value === 'object') { Object.keys(value).forEach(function (key) { freeze(value[key]); }); Object.freeze(value); }
    return value;
  }
  freeze(MATRIX);
  var own = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
  var object = function (o) { return !!o && typeof o === 'object' && !Array.isArray(o); };
  var finite = function (n) { return typeof n === 'number' && Number.isFinite(n); };
  var text = function (s) { return typeof s === 'string' && s.trim().length > 0; };
  var pad = function (n, width) { return String(n).padStart(width || 2, '0'); };
  var result = function (value, errors) { return { ok:errors.length === 0, value:errors.length ? null : value, errors:errors }; };
  var rowsOf = function (rows) { return rows === undefined ? MATRIX : (Array.isArray(rows) ? rows : []); };

  function parseTime(value) {
    if (finite(value)) return Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000 ? value : null;
    if (typeof value !== 'string') return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(value);
    if (!m || (m[7] && !m[8])) return null;
    var y = +m[1], mo = +m[2], day = +m[3], h = +m[4], min = +m[5], sec = +(m[6] || 0);
    var leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    var days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (y < 1 || mo < 1 || mo > 12 || day < 1 || day > days[mo - 1] || h > 23 || min > 59 || sec > 59) return null;
    var offset = 480;
    if (m[8] === 'Z') offset = 0;
    else if (m[8]) {
      var z = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8]);
      if (+z[2] > 23 || +z[3] > 59) return null;
      offset = (+z[2] * 60 + +z[3]) * (z[1] === '-' ? -1 : 1);
    }
    var d = new Date(0);
    d.setUTCFullYear(y, mo - 1, day);
    d.setUTCHours(h, min, sec, m[7] ? +(m[7] + '00').slice(0, 3) : 0);
    return parseTime(d.getTime() - offset * 60000);
  }
  function toInputTime(value) {
    var ms = parseTime(value);
    if (ms === null) return '';
    var d = new Date(ms + 480 * 60000);
    if (!Number.isFinite(d.getTime()) || d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999) return '';
    return pad(d.getUTCFullYear(), 4) + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + 'T' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
  }
  function formatTime(value) { return toInputTime(value).replace('T', ' '); }

  var REGION_KEYS = ['sys','comp','wall','spaces','posFrom','posTo','pos2From','pos2To','tubeFrom','tubeTo','dirs','parts','corners','layers','nozzles'];
  var ARRAY_KEYS = ['spaces','dirs','parts','corners','layers','nozzles'];
  var NUMBER_KEYS = ['posFrom','posTo','pos2From','pos2To','tubeFrom','tubeTo'];
  /* 历史系统码别名：后屏过热器由 HPGRQ 统一为 PSGRQ；读取旧配置区域时归一，避免匹配不到矩阵。 */
  var SYSTEM_ALIASES = { HPGRQ: 'PSGRQ' };
  function canonicalSys(value) {
    var sys = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return SYSTEM_ALIASES[sys] || sys;
  }
  /* loopPairing（悬挂屏F/B腿）与 dualDir（省煤器U上组/D下组，2026-11-08）：两个方向字母都是不同物理管段，双向都算规范方向 */
  function canonicalDirs(row) { return (row.loopPairing || row.dualDir) ? row.dirs : [row.dirs[0]]; }
  function between(n, lo, hi) { return n >= lo && n <= hi; }
  function selected(list, x) { return list === null || list.indexOf(x) !== -1; }
  function rangeContains(n, lo, hi) { return n !== null && (lo === null || n >= lo) && (hi === null || n <= hi); }
  function regionRows(r, rows) { return rows.filter(function (row) { return row && row.sys === r.sys && row.comp === r.comp && (r.wall === null || row.pos === r.wall); }); }

  function validateRegion(region, matrixRows) {
    var errors = [], rows = rowsOf(matrixRows);
    if (!object(region)) return result(null, ['region 必须为对象']);
    REGION_KEYS.forEach(function (k) { if (!own(region, k)) errors.push(k + ' 必须明确填写；全部/不适用使用 null'); });
    Object.keys(region).forEach(function (k) { if (REGION_KEYS.indexOf(k) < 0) errors.push('未知 region 字段: ' + k); });
    var r = {};
    REGION_KEYS.forEach(function (k) { r[k] = Array.isArray(region[k]) ? region[k].slice() : region[k]; });
    r.sys = canonicalSys(r.sys);
    if (!text(r.sys) || !text(r.comp)) errors.push('sys/comp 必须为系统和部件代码');
    if (r.wall !== null && ['F000','B000','L000','R000'].indexOf(r.wall) < 0) errors.push('wall 无效');
    NUMBER_KEYS.forEach(function (k) { if (r[k] !== null && (!Number.isSafeInteger(r[k]) || r[k] < 1)) errors.push(k + ' 必须为正整数或 null'); });
    ARRAY_KEYS.forEach(function (k) {
      if (r[k] === null) return;
      if (!Array.isArray(r[k]) || !r[k].length) { errors.push(k + ' 必须为非空数组或 null'); return; }
      var numeric = ['spaces','corners','nozzles'].indexOf(k) >= 0;
      if (r[k].some(function (v) { return numeric ? !Number.isSafeInteger(v) || v < 1 : !text(v); })) errors.push(k + ' 元素类型无效');
      r[k] = Array.from(new Set(r[k]));
    });
    [['posFrom','posTo'],['pos2From','pos2To'],['tubeFrom','tubeTo']].forEach(function (p) { if (r[p[0]] !== null && r[p[1]] !== null && r[p[0]] > r[p[1]]) errors.push(p[0] + ' 不得大于 ' + p[1]); });
    if (errors.length) return result(null, errors);
    var matches = regionRows(r, rows);
    if (!matches.length) return result(null, ['系统/部件/墙面组合不在矩阵内']);
    /* 同部件多矩阵行（如省煤器 SG=蛇形管tMax3+吊挂管tMax2，2026-11-08）：区域声明 dirs 时，
       只保留支持这些方向的行，范围/方向校验都按行 applicable，避免另一行的 tMax 误伤。 */
    if (r.dirs !== null) {
      var dirScoped = matches.filter(function (row) {
        return canonicalDirs(row).some(function (d) { return r.dirs.indexOf(d) !== -1; });
      });
      if (!dirScoped.length) return result(null, ['dirs 与该系统部件的规范方向不相交']);
      matches = dirScoped;
    }
    var applicable = function (keys, predicate) {
      if (!matches.some(predicate)) keys.forEach(function (k) { if (r[k] !== null) errors.push(k + ' 不适用于此系统部件，应为 null'); });
    };
    applicable(['wall'], function (row) { return !!row.pos; });
    applicable(['spaces'], function (row) { return !!row.spaces; });
    applicable(['posFrom','posTo'], function (row) { return !!row.pMax; });
    applicable(['pos2From','pos2To'], function (row) { return !!row.p2Max; });
    applicable(['tubeFrom','tubeTo'], function (row) { return row.special !== 'rsq' && !row.segSuffix; });
    applicable(['dirs'], function (row) { return row.special !== 'rsq'; });
    applicable(['corners','layers','nozzles'], function (row) { return row.special === 'rsq'; });
    function checkArray(k, valid) { if (r[k] !== null && r[k].some(function (v) { return !matches.some(function (row) { return valid(v, row); }); })) errors.push(k + ' 含矩阵外或非规范方向的值'); }
    checkArray('parts', function (v) { return v === 'Q' || v === 'W'; });
    checkArray('spaces', function (v, row) { return row.spaces && between(v, row.spaces[0], row.spaces[1]); });
    checkArray('dirs', function (v, row) { return row.dirs && canonicalDirs(row).indexOf(v) >= 0; });
    checkArray('corners', function (v, row) { return row.corners && between(v, row.corners[0], row.corners[1]); });
    checkArray('layers', function (v, row) { return row.layers && row.layers.indexOf(v) >= 0; });
    checkArray('nozzles', function (v, row) { return row.nozzles && between(v, row.nozzles[0], row.nozzles[1]); });
    [['posFrom','pMax'],['posTo','pMax'],['pos2From','p2Max'],['pos2To','p2Max'],['tubeFrom','tMax'],['tubeTo','tMax']].forEach(function (entry) {
      if (r[entry[0]] !== null && matches.some(function (row) { return row[entry[1]] && r[entry[0]] > row[entry[1]]; })) errors.push(entry[0] + ' 超出所选范围；请缩小墙面/部件范围');
    });
    if (r.parts && r.parts.indexOf('W') >= 0 && r.dirs && matches.every(function (row) { return row.loopPairing; }) && r.dirs.indexOf('F') < 0) errors.push('W 的规范方向为 F，不能选择仅 B 的弯头范围');
    return result(r, errors);
  }

  // parseTubeCodeParts 目前未直接导出；validateTubeCode.parts 来自同一个内部解析器。
  function canonicalParts(code, matrixRows) {
    var rows = rowsOf(matrixRows), normalized = code;
    for (var i = 0; i < 4; i += 1) {
      var changed = Assistant.canonicalTubeCode(normalized, rows);
      if (!changed || changed.code === normalized) break;
      normalized = changed.code;
    }
    var checked = Assistant.validateTubeCode(normalized, rows);
    if (!checked.valid || !checked.matched || checked.fieldPosition) return null;
    var p = typeof Assistant.parseTubeCodeParts === 'function' ? Assistant.parseTubeCodeParts(checked.code) : checked.parts;
    if (!p) return null;
    p = Object.assign({}, p);
    /* 集箱侧蛇形管（segSuffix）：编码无 Q/W 尾段与空间概念，校验通过即已是规范身份，直接返回 */
    if (checked.matched && checked.matched.segSuffix) return { code: checked.code, parts: p, row: checked.matched };
    if ((p.sys === 'DGRQ' || p.sys === 'DZRQ') && p.space === null) p.space = 1;
    var body = [];
    if (p.corner !== null) body = ['J' + p.corner, p.layer + p.nozzle];
    else {
      if (p.space !== null) body.push(p.space + 'KJ');
      body.push(p.pos);
      if (p.pos2) body.push(p.pos2);
      if (p.tube !== null) body.push(p.dir + pad(p.tube, 3));
    }
    return { code:[p.unit,p.sys,p.comp].concat(body, [p.partKind]).join('-'), parts:p, row:checked.matched };
  }
  function matchParts(p, r) {
    if (p.sys !== r.sys || p.comp !== r.comp || (r.wall !== null && p.pos !== r.wall) || !selected(r.parts, p.partKind)) return false;
    if (!selected(r.spaces, p.space) || !selected(r.corners, p.corner) || !selected(r.layers, p.layer) || !selected(r.nozzles, p.nozzle)) return false;
    if ((r.posFrom !== null || r.posTo !== null) && !rangeContains(p.posNum, r.posFrom, r.posTo)) return false;
    if ((r.pos2From !== null || r.pos2To !== null) && !rangeContains(p.pos2Num, r.pos2From, r.pos2To)) return false;
    // 低再未提供管号是未知单管身份，不等于 F001，不能命中任何指定单管/方向范围。
    if ((r.tubeFrom !== null || r.tubeTo !== null) && !rangeContains(p.tube, r.tubeFrom, r.tubeTo)) return false;
    return selected(r.dirs, p.dir);
  }
  function matchesRegion(code, region, unit, matrixRows) {
    if (unit !== '1' && unit !== '2') return false;
    var checked = validateRegion(region, matrixRows);
    if (!checked.ok) return false;
    var canonical = canonicalParts(code, matrixRows);
    return !!canonical && canonical.parts.boiler === unit && matchParts(canonical.parts, checked.value);
  }
  function ints(lo, hi) { var a = []; for (var i = lo; i <= hi; i += 1) a.push(i); return a; }
  function expandRegion(region, unit, matrixRows, limit) {
    var rows = rowsOf(matrixRows), checked = validateRegion(region, rows);
    if (!checked.ok || (unit !== '1' && unit !== '2')) return { count:0, codes:[] };
    limit = limit === undefined ? 20 : limit;
    if (!Number.isSafeInteger(limit) || limit < 0) limit = 0;
    var r = checked.value, seen = new Set(), codes = [];
    function add(code) {
      var normalized = canonicalParts(code, rows);
      if (!normalized || !matchParts(normalized.parts, r) || seen.has(normalized.code)) return;
      seen.add(normalized.code);
      if (codes.length < limit) codes.push(normalized.code);
    }
    regionRows(r, rows).forEach(function (row) {
      var prefix = unit + 'G-' + row.sys + '-' + row.comp;
      var parts = r.parts || ['Q','W'];
      if (row.special === 'rsq') {
        (r.corners || ints(row.corners[0], row.corners[1])).forEach(function (c) {
          (r.layers || row.layers).forEach(function (layer) {
            (r.nozzles || ints(row.nozzles[0], row.nozzles[1])).forEach(function (n) { parts.forEach(function (part) { add(prefix + '-J' + c + '-' + layer + n + '-' + part); }); });
          });
        });
        return;
      }
      var positions = row.pos ? [row.pos] : ints(r.posFrom || 1, r.posTo || row.pMax).map(function (n) { return row.posLetters[0] + pad(n, 3); });
      var positions2 = row.p2Max ? ints(r.pos2From || 1, r.pos2To || row.p2Max).map(function (n) { return row.pos2Letters[0] + pad(n, 3); }) : [null];
      var spaces = row.spaces ? (r.spaces || ints(row.spaces[0], row.spaces[1])) : [null];
      var dirs = canonicalDirs(row).filter(function (dir) { return selected(r.dirs, dir); });
      /* 集箱进出口侧蛇形管段（segSuffix）：尾部 -SQ-{U|D}，无管号与 Q/W 尾段 */
      if (row.segSuffix) {
        spaces.forEach(function (space) { positions.forEach(function (pos) { positions2.forEach(function (pos2) { dirs.forEach(function (dir) {
          add(prefix + '-' + [space === null ? null : space + 'KJ', pos, pos2, row.segSuffix, dir].filter(function (x) { return x !== null; }).join('-'));
        }); }); }); });
        return;
      }
      spaces.forEach(function (space) { positions.forEach(function (pos) { positions2.forEach(function (pos2) { dirs.forEach(function (dir) {
        ints(r.tubeFrom || 1, r.tubeTo || row.tMax).forEach(function (tube) { parts.forEach(function (part) {
          // 弯头只记 F，B-W 归一后去重；B-only/null-parts 不扩大到 F。
          if (row.loopPairing && part === 'W' && dir !== 'F') return;
          add(prefix + '-' + [space === null ? null : space + 'KJ',pos,pos2,dir + pad(tube, 3),part].filter(function (x) { return x !== null; }).join('-'));
        }); });
      }); }); }); });
    });
    return { count:seen.size, codes:codes };
  }

  function pointErrors(point) {
    return !object(point) || !text(point.id) || (point.unit !== '1' && point.unit !== '2') ? ['point 必须含有效 id 和 unit（1/2 字符串）'] : [];
  }
  function resolveConfig(configs, pointId, at) {
    var time = parseTime(at);
    if (time === null || !Array.isArray(configs)) return null;
    var found = null, ambiguous = false;
    configs.forEach(function (c) {
      if (!object(c) || c.pointId !== pointId) return;
      var t = parseTime(c.effectiveFrom);
      if (t === null || t > time) return;
      if (!found || t > parseTime(found.effectiveFrom)) { found = c; ambiguous = false; }
      else if (t === parseTime(found.effectiveFrom) && c.id !== found.id) ambiguous = true;
    });
    return ambiguous ? null : found;
  }
  function getConfigEffectiveTo(config, configs) {
    var start = parseTime(config && config.effectiveFrom), end = null;
    if (start === null) return null;
    (Array.isArray(configs) ? configs : []).forEach(function (c) {
      if (!c || c.pointId !== config.pointId || c.id === config.id) return;
      var t = parseTime(c.effectiveFrom);
      if (t !== null && t > start && (end === null || t < end)) end = t;
    });
    return end;
  }
  function covers(record, config, configs) {
    var start = parseTime(record.startAt), end = record.endAt === null ? null : parseTime(record.endAt);
    if (start === null || config.pointId !== record.pointId) return false;
    var at = resolveConfig(configs, record.pointId, start);
    if (!at || at.id !== config.id) return false;
    if (record.kind === 'observation') return record.endAt === null;
    if (record.kind !== 'interval' || (record.endAt !== null && (end === null || end <= start))) return false;
    var boundary = getConfigEffectiveTo(config, configs);
    return boundary === null || (end !== null && end <= boundary);
  }
  function groupByPoint(items) {
    var groups = new Map();
    items.forEach(function (item) {
      if (!item) return;
      if (!groups.has(item.pointId)) groups.set(item.pointId, []);
      groups.get(item.pointId).push(item);
    });
    return groups;
  }
  // 每次批量计算建立独立索引。保留所有版本（包括未映射版本）作为生效边界。
  function configLookup(configs, grouped = groupByPoint(configs)) {
    var index = new Map();
    grouped.forEach(function (versions, pointId) {
      var byId = new Map(), times = new Map(), repeated = false;
      versions.forEach(function (c) {
        if (byId.has(c.id)) repeated = true;
        else byId.set(c.id, c);
        var at = parseTime(c.effectiveFrom);
        if (at !== null) times.set(at, times.has(at) ? null : c);
      });
      // 重复 ID 的异常输入仍按原来的首个引用与逐项生效期判定处理。
      if (repeated) {
        index.set(pointId, function (r) {
          var c = byId.get(r.configId);
          return c && covers(r, c, versions) ? c : null;
        });
        return;
      }
      var windows = new Map();
      var starts = Array.from(times.keys()).sort(function (a, b) { return a - b; });
      starts.forEach(function (from, i) {
        var c = times.get(from);
        if (object(c)) windows.set(c.id, { config:c, from:from, to:starts[i + 1] });
      });
      index.set(pointId, function (r, start, end) {
        var w = windows.get(r.configId);
        if (!w || start === null || start < w.from || (w.to !== undefined && start >= w.to)) return null;
        if (r.kind === 'observation') return r.endAt === null ? w.config : null;
        if (r.kind !== 'interval' || (r.endAt !== null && (end === null || end <= start))) return null;
        return w.to === undefined || (end !== null && end <= w.to) ? w.config : null;
      });
    });
    return function (r, start, end) {
      var lookup = index.get(r.pointId);
      return lookup ? lookup(r, start, end) : null;
    };
  }
  function stable(value) {
    if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
    if (object(value)) return '{' + Object.keys(value).sort().map(function (k) { return JSON.stringify(k) + ':' + stable(value[k]); }).join(',') + '}';
    return JSON.stringify(value);
  }
  function hasLimit(config) { return !!config && finite(config.limitC) && text(config.limitBasis); }
  function validateConfig(config, point, existingConfigs, records) {
    var errors = pointErrors(point);
    if (!object(config)) return result(null, errors.concat(['config 必须为对象']));
    existingConfigs = Array.isArray(existingConfigs) ? existingConfigs : [];
    records = Array.isArray(records) ? records : [];
    var c = Object.assign({}, config), time = parseTime(c.effectiveFrom);
    if (!text(c.id)) errors.push('config.id 不能为空');
    if (!point || c.pointId !== point.id) errors.push('config.pointId 与测点不一致');
    if (!Number.isSafeInteger(c.revision) || c.revision < 1) errors.push('config.revision 必须为正整数');
    if (time === null) errors.push('effectiveFrom 必须为有效时间'); else c.effectiveFrom = time;
    if (own(c, 'effectiveTo')) errors.push('effectiveTo 由下一配置推导，不可写入');
    if (typeof c.mappingConfirmed !== 'boolean') errors.push('mappingConfirmed 必须为布尔值');
    if (typeof c.mappingBasis !== 'string' || typeof c.limitBasis !== 'string') errors.push('mappingBasis/limitBasis 必须为字符串');
    if (c.limitC !== null && !finite(c.limitC)) errors.push('limitC 必须为有限温度或 null，不能默认为零');
    if (c.limitC !== null && !text(c.limitBasis)) errors.push('有温度限值必须填写依据');
    if (!Array.isArray(c.regions)) errors.push('regions 必须为数组');
    else {
      c.regions = c.regions.map(function (r, index) {
        var validated = validateRegion(r);
        validated.errors.forEach(function (e) { errors.push('regions[' + index + ']: ' + e); });
        return validated.value;
      });
    }
    if (c.mappingConfirmed && (!Array.isArray(c.regions) || !c.regions.length || !text(c.mappingBasis))) errors.push('确认映射必须有区域和映射依据');
    var same = existingConfigs.filter(function (x) { return x && x.id === c.id; });
    if (same.length && same.some(function (x) { return stable(x) !== stable(c); })) errors.push('历史配置不可修改；请新建配置版本');
    var others = existingConfigs.filter(function (x) { return x && x.id !== c.id; });
    var siblings = others.filter(function (x) { return x.pointId === c.pointId; });
    if (siblings.some(function (x) { return parseTime(x.effectiveFrom) === time; })) errors.push('同一测点的配置生效时间不能重复');
    if (siblings.some(function (x) { return x.revision === c.revision; })) errors.push('同一测点的配置序号不能重复');
    if (!same.length) {
      var maxRevision = siblings.reduce(function (n, x) { return Number.isSafeInteger(x.revision) ? Math.max(n, x.revision) : n; }, 0);
      if (c.revision !== maxRevision + 1) errors.push('新配置 revision 必须为现有最大序号加一');
    }
    if (!errors.length) {
      var lookup = configLookup(siblings.concat([c]));
      records.forEach(function (r) {
        if (!r || r.pointId !== c.pointId) return;
        if (!lookup(r, parseTime(r.startAt), parseTime(r.endAt))) errors.push('配置生效期会改变既有记录版本或跨越区间: ' + (r.id || '(无编号)'));
      });
    }
    return result(c, errors);
  }
  function validateRecord(record, point, configs, now) {
    var errors = pointErrors(point);
    if (!object(record)) return result(null, errors.concat(['record 必须为对象']));
    configs = Array.isArray(configs) ? configs : [];
    var r = Object.assign({}, record), start = parseTime(r.startAt), end = r.endAt === null ? null : parseTime(r.endAt);
    var current = parseTime(now === undefined ? Date.now() : now);
    if (!text(r.id)) errors.push('record.id 不能为空');
    if (!point || r.pointId !== point.id) errors.push('record.pointId 与测点不一致');
    if (['observation','interval'].indexOf(r.kind) < 0) errors.push('kind 必须为 observation 或 interval');
    if (['active','void'].indexOf(r.status) < 0) errors.push('status 必须为 active 或 void');
    if (!Number.isSafeInteger(r.revision) || r.revision < 1) errors.push('record.revision 必须为正整数');
    if (typeof r.verified !== 'boolean') errors.push('verified 必须为布尔值');
    if (typeof r.note !== 'string') errors.push('note 必须为字符串');
    if (r.kind === 'interval' && !text(r.note)) errors.push('interval 必须填写人工核定依据/备注 note');
    if (!finite(r.temperatureC)) errors.push('temperatureC 必须为有限数值且不可为空');
    if (start === null) errors.push('startAt 必须为有效时间'); else r.startAt = start;
    if (r.endAt !== null && end === null) errors.push('endAt 必须为有效时间或 null'); else r.endAt = end;
    if (current === null) errors.push('now 必须为有效时间');
    else if ((start !== null && start > current) || (end !== null && end > current)) errors.push('记录时间不得位于未来');
    if (r.kind === 'observation' && record.endAt !== null) errors.push('observation 只能为时点，endAt 必须为 null');
    if (r.kind === 'interval' && end !== null && start !== null && end <= start) errors.push('interval 结束必须晚于开始');
    var config = configs.find(function (c) { return c && c.id === r.configId && c.pointId === r.pointId; });
    if (!config) errors.push('configId 必须引用本测点的配置');
    else {
      if (!covers(r, config, configs)) errors.push('configId 与生效期不一致，区间不得跨配置边界（未结束区间须先结束）');
      if (r.kind === 'interval') {
        if (!hasLimit(config)) errors.push('interval 需要有依据的确认限值');
        else if (!finite(r.temperatureC) || r.temperatureC < config.limitC) errors.push('interval 温度不得低于限值');
      }
    }
    if (r.kind === 'interval' && end !== null && r.verified !== true) errors.push('已结束 interval 必须人工核定 verified=true');
    return result(r, errors);
  }

  function windowBounds(options) {
    options = object(options) ? options : {};
    var from = options.from === undefined || options.from === null ? -Infinity : parseTime(options.from);
    var to = options.to === undefined || options.to === null ? Infinity : parseTime(options.to);
    return { from:from, to:to, valid:from !== null && to !== null && from <= to };
  }
  function mergeIntervals(intervals, options) {
    var w = windowBounds(options);
    if (!w.valid || w.from === w.to) return [];
    var sorted = (Array.isArray(intervals) ? intervals : []).map(function (r) {
      if (!r) return null;
      var a = parseTime(r.startAt), b = parseTime(r.endAt);
      if (a === null || b === null || b <= a) return null;
      a = Math.max(a, w.from); b = Math.min(b, w.to);
      return b > a ? { startAt:a, endAt:b } : null;
    }).filter(Boolean).sort(function (a, b) { return a.startAt - b.startAt || a.endAt - b.endAt; });
    var merged = [];
    sorted.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r.startAt <= last.endAt) last.endAt = Math.max(last.endAt, r.endAt);
      else merged.push({ startAt:r.startAt, endAt:r.endAt });
    });
    return merged;
  }
  function latestRecords(records) {
    var byId = new Map(), anonymous = [];
    (Array.isArray(records) ? records : []).forEach(function (r) {
      if (!object(r)) return;
      if (!text(r.id)) { anonymous.push(r); return; }
      var old = byId.get(r.id);
      if (!old || (r.revision || 0) >= (old.revision || 0)) byId.set(r.id, r);
    });
    return Array.from(byId.values()).concat(anonymous);
  }
  function emptySummary() {
    return { recordCount:0, observationCount:0, intervalRecordCount:0, openCount:0, mergedCount:0, durationMs:0, longestMs:0, peakC:null, maxExcessC:null, intervals:[], latestAt:null, partialPeak:false, peakFromClippedInterval:false, estimatedPeakC:null, estimatedMaxExcessC:null, peakIncludesObservations:false, partialIntervalCount:0, excludedIntervalCount:0 };
  }
  function maxNullable(a, b) { return a === null ? b : Math.max(a, b); }
  function summarize(records, configs, options, lookup = null) {
    var s = emptySummary(), w = windowBounds(options), intervals = [];
    configs = Array.isArray(configs) ? configs : [];
    if (!w.valid) { s.errors = ['统计窗口无效']; return s; }
    if (w.from === w.to) return s;
    lookup = lookup || configLookup(configs);
    latestRecords(records).forEach(function (r) {
      if (r.status !== 'active' || !finite(r.temperatureC)) return;
      var start = parseTime(r.startAt), end = r.endAt === null ? null : parseTime(r.endAt);
      var config = lookup(r, start, end);
      if (!config) return;
      var observation = r.kind === 'observation';
      if (observation ? start < w.from || start >= w.to : start >= w.to || (end !== null && end <= w.from)) return;
      s.recordCount += 1;
      var partial = false, estimate = false;
      if (observation) s.observationCount += 1;
      else {
        s.intervalRecordCount += 1;
        if (end === null) { s.openCount += 1; estimate = true; }
        else {
          partial = start < w.from || end > w.to;
          estimate = partial;
          if (partial) { s.partialIntervalCount += 1; s.partialPeak = true; s.peakFromClippedInterval = true; }
          if (r.verified === true && text(r.note) && hasLimit(config) && r.temperatureC >= config.limitC) intervals.push({ startAt:start, endAt:end });
          else s.excludedIntervalCount += 1;
        }
      }
      var excess = hasLimit(config) ? Math.max(0, r.temperatureC - config.limitC) : null;
      if (estimate) {
        s.estimatedPeakC = maxNullable(s.estimatedPeakC, r.temperatureC);
        if (excess !== null) s.estimatedMaxExcessC = maxNullable(s.estimatedMaxExcessC, excess);
      } else {
        if (s.peakC === null || r.temperatureC > s.peakC) s.peakIncludesObservations = observation;
        else if (r.temperatureC === s.peakC && observation) s.peakIncludesObservations = true;
        s.peakC = maxNullable(s.peakC, r.temperatureC);
        if (excess !== null) s.maxExcessC = maxNullable(s.maxExcessC, excess);
      }
      // latestAt 是窗口内已有证据覆盖的最近边界，不把 open 延长到 now。
      var latest = observation || end === null ? start : Math.min(end, w.to);
      if (latest >= w.from) s.latestAt = maxNullable(s.latestAt, latest);
    });
    s.intervals = mergeIntervals(intervals, options);
    s.mergedCount = s.intervals.length;
    s.intervals.forEach(function (r) { var ms = r.endAt - r.startAt; s.durationMs += ms; s.longestMs = Math.max(s.longestMs, ms); });
    return s;
  }
  /* 精确点位身份：同一机组内 DCS Tag 完全一致才算同一个点；名称、描述不参与身份。 */
  function pointIdentity(point) {
    return point && text(point.unit) && text(point.tag) ? point.unit + '|' + String(point.tag).trim().toUpperCase() : null;
  }
  /* 超限幅度分档只是筛查模板，不是规范强制阈值。DL/T 654-2022 与
   * GB/T 30580-2022 采用线性损伤/L-M 法，寿命计算另需材料、壁温、应力、
   * 运行小时及专业评定；本模块绝不把分档时长折算成寿命损耗。 */
  var BAND_POLICY = freeze({
    id: 'exceedance-5-10-20',
    edgesC: [5, 10, 20],
    label: '超限幅度分档（0～<5、5～<10、10～<20、≥20℃）',
    basis: '筛查模板，不是 DL/T 654-2022 或 GB/T 30580-2022 的强制阈值。规范采用线性损伤/L-M 方法，计算蠕变寿命还需材料、金属壁温、应力、运行小时及专业评定；本分档只用于同一测点内的时长归集和排序。'
  });
  function bandEdges(edges) {
    var source = Array.isArray(edges) ? edges : BAND_POLICY.edgesC;
    var clean = [];
    source.forEach(function (value) {
      if (finite(value) && value > 0 && (!clean.length || value > clean[clean.length - 1])) clean.push(value);
    });
    return clean.length ? clean : BAND_POLICY.edgesC.slice();
  }
  function bandIndex(excess, edges) {
    if (!finite(excess) || excess < 0) return -1;
    for (var i = 0; i < edges.length; i += 1) if (excess < edges[i]) return i;
    return edges.length;
  }
  function bandMeta(edges) {
    var out = [];
    for (var i = 0; i <= edges.length; i += 1) {
      var from = i === 0 ? 0 : edges[i - 1];
      var to = i === edges.length ? null : edges[i];
      out.push({ key:'b' + i, fromC:from, toC:to, label:to === null ? '≥' + from + '℃' : from + '～<' + to + '℃' });
    }
    return out;
  }
  /* 每条已核定区间按“最高温度相对当时有效限值”的超限幅度归档。
   * 重叠时段只计一次，并归入重叠中的最高档；因此各档时长之和等于总并集时长。 */
  function bandSummary(records, configs, options, lookup = null) {
    options = object(options) ? options : {};
    configs = Array.isArray(configs) ? configs : [];
    var w = windowBounds(options), edges = bandEdges(options.edgesC), meta = bandMeta(edges);
    var policy = { id: options.policyId || BAND_POLICY.id, edgesC: edges.slice(), basis: options.policyBasis || BAND_POLICY.basis };
    var bands = meta.map(function (item) { return { key:item.key, label:item.label, fromC:item.fromC, toC:item.toC, ms:0, recordCount:0 }; });
    var empty = { bands:bands, durationMs:0, recordCount:0, policy:policy, method:'interval_peak_highest_overlap' };
    if (!w.valid || w.from === w.to) return empty;
    var pointId = options.pointId === undefined ? null : options.pointId;
    lookup = lookup || configLookup(configs);
    var intervals = [];
    latestRecords(records).forEach(function (r) {
      if (!object(r) || r.status !== 'active' || r.kind !== 'interval' || r.verified !== true) return;
      if (!finite(r.temperatureC) || !text(r.note)) return;
      if (pointId !== null && r.pointId !== pointId) return;
      var start = parseTime(r.startAt), end = r.endAt === null ? null : parseTime(r.endAt);
      if (start === null || end === null || end <= start) return;
      if (start >= w.to || end <= w.from) return;
      var config = lookup(r, start, end);
      if (!hasLimit(config) || r.temperatureC < config.limitC) return;
      var band = bandIndex(Math.max(0, r.temperatureC - config.limitC), edges);
      if (band < 0) return;
      var a = Math.max(start, w.from), b = Math.min(end, w.to);
      if (b <= a) return;
      intervals.push({ startAt:a, endAt:b, band:band });
      bands[band].recordCount += 1;
    });
    var marks = [];
    intervals.forEach(function (item) {
      marks.push({ at:item.startAt, band:item.band, delta:1 });
      marks.push({ at:item.endAt, band:item.band, delta:-1 });
    });
    marks.sort(function (a, b) { return a.at - b.at || a.band - b.band; });
    var active = new Array(meta.length).fill(0), cursor = null, duration = 0, index = 0;
    while (index < marks.length) {
      var at = marks[index].at;
      if (cursor !== null && at > cursor) {
        var top = -1;
        for (var i = meta.length - 1; i >= 0; i -= 1) if (active[i] > 0) { top = i; break; }
        if (top >= 0) { bands[top].ms += at - cursor; duration += at - cursor; }
      }
      while (index < marks.length && marks[index].at === at) {
        active[marks[index].band] += marks[index].delta;
        index += 1;
      }
      cursor = at;
    }
    return { bands:bands, durationMs:duration, recordCount:intervals.length, policy:policy, method:'interval_peak_highest_overlap' };
  }
  /* 投产以来累计：只使用同一个测点（unit + 精确 Tag）的记录。
   * 有投产日期时从投产日期起算；没有时明确回退到最早登记记录，不冒充投产起点。
   * 起点之前的记录整条排除，不做边界裁剪，避免把投运前事件算进终身累计。 */
  function lifetimeSummary(records, configs, point, options) {
    options = object(options) ? options : {};
    configs = Array.isArray(configs) ? configs : [];
    var nowAt = parseTime(options.now === undefined ? Date.now() : options.now);
    // Resolve corrections and voids first, as summarize/bandSummary do. An old
    // active revision must not survive its newer void or set an obsolete origin.
    var all = latestRecords(records).filter(function (r) {
      return object(r) && r.status === 'active' && (!point || r.pointId === point.id);
    });
    var starts = all.map(function (r) { return parseTime(r.startAt); }).filter(finite);
    var commissionedAt = point ? parseTime(point.commissionedAt) : null;
    var fromAt = commissionedAt !== null ? commissionedAt : (starts.length ? Math.min.apply(null, starts) : null);
    var basis = commissionedAt !== null ? 'commissioned' : (fromAt !== null ? 'earliest_record' : 'none');
    if (nowAt === null || fromAt === null || fromAt > nowAt) {
      var stopped = bandSummary([], configs, { from:0, to:0, edgesC:options.edgesC });
      return { basis:basis, fromAt:fromAt, toAt:nowAt, durationMs:0, recordCount:0, intervalRecordCount:0, openCount:0,
        beforeStartRecordCount:fromAt === null ? 0 : all.length, firstEvidenceAt:null, lastEvidenceAt:null,
        peakC:null, maxExcessC:null, bands:stopped.bands, bandDurationMs:0, bandPolicy:stopped.policy, bandMethod:stopped.method };
    }
    var before = all.filter(function (r) { var start = parseTime(r.startAt); return start !== null && start < fromAt; });
    var eligible = all.filter(function (r) { var start = parseTime(r.startAt); return start !== null && start >= fromAt; });
    var lookup = configLookup(configs);
    var summary = summarize(eligible, configs, { from:fromAt, to:nowAt }, lookup);
    var bands = bandSummary(eligible, configs, { from:fromAt, to:nowAt, edgesC:options.edgesC }, lookup);
    var last = summary.intervals.length ? summary.intervals[summary.intervals.length - 1] : null;
    return { basis:basis, fromAt:fromAt, toAt:nowAt, durationMs:summary.durationMs, recordCount:summary.recordCount,
      intervalRecordCount:summary.intervalRecordCount, openCount:summary.openCount, beforeStartRecordCount:before.length,
      firstEvidenceAt:summary.intervals.length ? summary.intervals[0].startAt : null, lastEvidenceAt:last ? last.endAt : null,
      peakC:summary.peakC, maxExcessC:summary.maxExcessC, bands:bands.bands, bandDurationMs:bands.durationMs,
      bandPolicy:bands.policy, bandMethod:bands.method };
  }
  function summarizeTube(code, points, configs, records, options, matrixRows) {
    options = object(options) ? options : {};
    points = Array.isArray(points) ? points : []; configs = Array.isArray(configs) ? configs : [];
    var rows = rowsOf(matrixRows), normalized = canonicalParts(code, rows);
    var installedAt = options.installedAt === undefined || options.installedAt === null ? null : parseTime(options.installedAt);
    var w = windowBounds(options), currentOptions = { from:options.from, to:options.to };
    var currentAt = parseTime(options.now === undefined ? Date.now() : options.now);
    var errors = [];
    if (currentAt === null) errors.push('now 必须为有效时间');
    if (installedAt === null && options.installedAt !== undefined && options.installedAt !== null) errors.push('installedAt 无效；不能忽略换管边界');
    if (!w.valid) errors.push('统计窗口无效');
    if (installedAt !== null && w.valid) currentOptions.from = Math.max(w.from, installedAt);
    if (errors.length || (w.valid && currentOptions.from !== undefined && parseTime(currentOptions.from) > w.to)) currentOptions = { from:0, to:0 };
    var associations = [], allRecords = [], seenPoints = new Set();
    var byPoint = groupByPoint(configs), recordsByPoint = groupByPoint(latestRecords(records));
    var lookup = configLookup(configs, byPoint);
    if (normalized) points.forEach(function (point) {
      if (!point || seenPoints.has(point.id) || point.unit !== normalized.parts.boiler) return;
      seenPoints.add(point.id);
      var versions = byPoint.get(point.id) || [];
      var mapped = versions.filter(function (c) {
        return c.mappingConfirmed === true && text(c.mappingBasis) && Array.isArray(c.regions) && c.regions.some(function (region) {
          var check = validateRegion(region, rows);
          return check.ok && matchParts(normalized.parts, check.value);
        });
      });
      if (!mapped.length) return;
      var ids = new Set(mapped.map(function (c) { return c.id; }));
      var matchingRecords = (recordsByPoint.get(point.id) || []).filter(function (r) { return ids.has(r.configId); });
      var currentConfig = resolveConfig(versions, point.id, currentAt);
      var currentlyMapped = currentConfig && ids.has(currentConfig.id);
      // 未来/已迁走且无有效 active 证据的旧映射，不伪装成当前关联。
      if (!currentlyMapped && !summarize(matchingRecords, configs, undefined, lookup).recordCount) return;
      matchingRecords.forEach(function (r) { allRecords.push(r); });
      var ptBands = bandSummary(matchingRecords, configs, currentOptions, lookup);
      var isDirect = !!(normalized && normalized.parts && Number.isSafeInteger(point.directPos) && point.directPos === normalized.parts.posNum);
      associations.push({ point:point, configs:mapped, isDirect:isDirect, bands:ptBands.bands, summary:summarize(matchingRecords, configs, currentOptions, lookup), areaSummary:summarize(matchingRecords, configs, options, lookup) });
    });
    var summary = summarize(allRecords, configs, currentOptions, lookup);
    var bandsOut = bandSummary(allRecords, configs, currentOptions, lookup);
    var areaBandsOut = bandSummary(allRecords, configs, options, lookup);
    var out = { status:!associations.length ? 'unmapped' : summary.recordCount ? 'available' : 'no-records', points:associations, summary:summary, areaSummary:summarize(allRecords, configs, options, lookup), bandSummary:bandsOut, areaBandSummary:areaBandsOut, tubePosNum:normalized && normalized.parts ? normalized.parts.posNum : null, installedAt:installedAt, code:normalized ? normalized.code : null };
    if (!normalized) errors.push('管段编码无效或未在已确认矩阵范围内');
    if (errors.length) out.errors = errors;
    return out;
  }

  /* 超温热暴露对炉管寿命预测的修正系数与双轨预测纯函数。
   * 保留原几何测厚基线不变，输出可解释、单调有界（1.000～1.650）的热劣化加速修正结果。 */
  var THERMAL_BAND_WEIGHTS = freeze([1.0, 1.8, 3.2, 5.5]);
  var MAX_THERMAL_DELTA = 0.65;
  function measurementEta(type) {
    if (type === 'tube_wall') return 1.0;
    if (type === 'header_wall') return 0.9;
    return 0;
  }
  function roundTo(val, digits) {
    var p = Math.pow(10, digits || 3);
    return Math.round(val * p) / p;
  }
  function extractBandHours(bands, fallbackDurationMs, fallbackExcessC) {
    var hours = [0, 0, 0, 0];
    if (Array.isArray(bands) && bands.length) {
      for (var i = 0; i < Math.min(4, bands.length); i += 1) {
        var ms = object(bands[i]) ? bands[i].ms : bands[i];
        if (finite(ms) && ms > 0) hours[i] = ms / 3600000;
      }
      var sum = hours[0] + hours[1] + hours[2] + hours[3];
      if (sum > 0 || !finite(fallbackDurationMs) || fallbackDurationMs <= 0) return hours;
    }
    if (finite(fallbackDurationMs) && fallbackDurationMs > 0) {
      var idx = bandIndex(finite(fallbackExcessC) ? fallbackExcessC : 0, BAND_POLICY.edgesC);
      hours[idx < 0 ? 0 : Math.min(3, idx)] = fallbackDurationMs / 3600000;
    }
    return hours;
  }
  function pointThermalFactor(point, bandsInput, summaryInput, options) {
    options = object(options) ? options : {};
    var mType = point && point.measurementType ? point.measurementType : 'other';
    var eta = measurementEta(mType);
    var direct = options.direct !== undefined ? !!options.direct : true;
    var sharedPanel = !!(point && point.system === 'DPGRQ' && point.directPos == null);
    var kappa = direct ? (sharedPanel ? 0.92 : 1.0) : 0.85;
    var durMs = summaryInput && finite(summaryInput.durationMs) ? summaryInput.durationMs : 0;
    var maxExcess = summaryInput && finite(summaryInput.maxExcessC) ? summaryInput.maxExcessC : 0;
    var bands = Array.isArray(bandsInput) ? bandsInput : (bandsInput && Array.isArray(bandsInput.bands) ? bandsInput.bands : null);
    if (!durMs && bands) durMs = bands.reduce(function (acc, b) { return acc + (object(b) && finite(b.ms) ? b.ms : 0); }, 0);
    var bandHours = extractBandHours(bands, durMs, maxExcess);
    var rawHours = durMs / 3600000;
    var eqHours = 0;
    for (var i = 0; i < 4; i += 1) eqHours += THERMAL_BAND_WEIGHTS[i] * bandHours[i];
    if (eta <= 0 || eqHours <= 0 || rawHours <= 0) {
      return { factor:1, deltaPct:0, rawHours:roundTo(rawHours, 4), equivalentHours:roundTo(eqHours, 4), bandHours:bandHours, maxExcessC:maxExcess, eta:eta, kappa:kappa, direct:direct };
    }
    var excessTerm = 0.008 * Math.max(0, maxExcess - 5);
    var delta = Math.min(MAX_THERMAL_DELTA, eta * kappa * (0.06 * Math.log(1 + eqHours) + excessTerm));
    var factor = roundTo(1 + delta, 4);
    return { factor:factor, deltaPct:roundTo((factor - 1) * 100, 2), rawHours:roundTo(rawHours, 4), equivalentHours:roundTo(eqHours, 4), bandHours:bandHours, maxExcessC:maxExcess, eta:eta, kappa:kappa, direct:direct };
  }
  function crossYearAt(lastYear, lastVal, threshold, rate) {
    if (!finite(lastYear) || !finite(lastVal) || !finite(threshold) || !finite(rate) || rate <= 0) return Infinity;
    if (lastVal <= threshold) return lastYear;
    return lastYear + (lastVal - threshold) / rate;
  }
  function twoYearWithRates(currentVal, threshold, slowRate, fastRate, basis) {
    if (!finite(currentVal)) return null;
    var high = currentVal - slowRate * 2;
    var low = currentVal - fastRate * 2;
    var thresh = finite(threshold) && threshold > 0 ? threshold : null;
    return {
      basis: basis,
      wallHigh: high,
      wallLow: low,
      wallMid: (high + low) / 2,
      margin: thresh !== null ? low - thresh : null,
      touchesThreshold: thresh !== null ? low <= thresh : null,
      certainlyBelow: thresh !== null ? high <= thresh : null
    };
  }
  function computeThermalCorrection(evidenceInput, baseTrend) {
    var ev = evidenceInput && evidenceInput.evidence ? evidenceInput.evidence : evidenceInput;
    var evStatus = (evidenceInput && evidenceInput.status) || (ev && ev.status) || 'unavailable';
    if (!ev || evStatus === 'error' || evStatus === 'unavailable') {
      return { applicable:false, hasOvertemp:false, status:'unavailable', factor:1, deltaPct:0, reason:(evidenceInput && evidenceInput.message) || '温度证据尚未就绪，暂维持几何测厚基线' };
    }
    if (evStatus === 'unmapped' || !Array.isArray(ev.points) || !ev.points.length) {
      return { applicable:false, hasOvertemp:false, status:'unmapped', factor:1, deltaPct:0, reason:'该管段暂无确认关联的壁温测点，维持几何测厚基线' };
    }
    var installedAt = ev.installedAt !== undefined ? ev.installedAt : (evidenceInput && evidenceInput.installedAt !== undefined ? evidenceInput.installedAt : null);
    var activeSummary = ev.summary || emptySummary();
    var areaSummary = ev.areaSummary || activeSummary;
    var activeBands = ev.bandSummary && Array.isArray(ev.bandSummary.bands) ? ev.bandSummary.bands : null;
    var tubePosNum = finite(ev.tubePosNum) ? ev.tubePosNum : null;
    if (tubePosNum === null && ev.code) {
      var parsed = canonicalParts(ev.code);
      if (parsed && parsed.parts) tubePosNum = parsed.parts.posNum;
    }

    var bestEta = 0, anyDirect = false, anyShared = false, activePoints = [];
    ev.points.forEach(function (entry) {
      var pt = entry && entry.point;
      if (!pt) return;
      var e = measurementEta(pt.measurementType);
      var ptSum = entry.summary || emptySummary();
      var isDirect = entry.isDirect === true || (tubePosNum !== null && Number.isSafeInteger(pt.directPos) && pt.directPos === tubePosNum);
      var isShared = pt.system === 'DPGRQ' && pt.directPos == null;
      if (ptSum.durationMs > 0 && e > 0) {
        if (e > bestEta) bestEta = e;
        if (isDirect) anyDirect = true;
        if (isShared) anyShared = true;
      } else if (bestEta === 0 && e > 0) {
        bestEta = e;
        if (isDirect) anyDirect = true;
        if (isShared) anyShared = true;
      }
      activePoints.push({
        id: pt.id, unit: pt.unit, tag: pt.tag, name: pt.name, panel: pt.panel || '',
        measurementType: pt.measurementType, isDirect: isDirect,
        durationMs: ptSum.durationMs || 0, areaDurationMs: (entry.areaSummary && entry.areaSummary.durationMs) || 0,
        mergedCount: ptSum.mergedCount || 0, peakC: ptSum.peakC, maxExcessC: ptSum.maxExcessC
      });
    });

    var durMs = activeSummary.durationMs || 0;
    var maxExcess = finite(activeSummary.maxExcessC) ? activeSummary.maxExcessC : 0;
    var bandHours = extractBandHours(activeBands, durMs, maxExcess);
    var rawHours = durMs / 3600000;
    var eqHours = 0;
    for (var b = 0; b < 4; b += 1) eqHours += THERMAL_BAND_WEIGHTS[b] * bandHours[b];
    var kappa = anyDirect ? 1.0 : (anyShared ? 0.92 : 0.85);
    var couplingLabel = anyDirect ? '本排直测' : (anyShared ? '全大屏出口区域壁温' : '邻近排就近代表');
    var hasOvertemp = bestEta > 0 && durMs > 0 && eqHours > 0;
    var delta = hasOvertemp ? Math.min(MAX_THERMAL_DELTA, bestEta * kappa * (0.06 * Math.log(1 + eqHours) + 0.008 * Math.max(0, maxExcess - 5))) : 0;
    var factor = roundTo(1 + delta, 4);
    var deltaPct = roundTo((factor - 1) * 100, 2);
    var scopeText = installedAt !== null
      ? '按最近换管日 ' + formatTime(installedAt) + ' 之后服役期累计'
      : '按已采集历史累计';

    var out = {
      applicable: bestEta > 0,
      hasOvertemp: hasOvertemp,
      status: !bestEta ? 'non-wall-point' : (hasOvertemp ? 'adjusted' : 'baseline'),
      factor: factor,
      deltaPct: deltaPct,
      eta: bestEta,
      kappa: kappa,
      couplingLabel: couplingLabel,
      scopeText: scopeText,
      rawHours: roundTo(rawHours, 4),
      areaHours: roundTo((areaSummary.durationMs || 0) / 3600000, 4),
      equivalentHours: roundTo(eqHours, 4),
      bandHours: bandHours.map(function (h) { return roundTo(h, 4); }),
      mergedCount: activeSummary.mergedCount || 0,
      peakC: activeSummary.peakC,
      maxExcessC: activeSummary.maxExcessC,
      points: activePoints,
      reason: !bestEta ? '关联测点为蒸汽/烟温辅助点，不放大单管壁厚减薄速率'
        : hasOvertemp ? (scopeText + '超温 ' + roundTo(rawHours, 3) + ' h（等效热暴露 ' + roundTo(eqHours, 3) + ' h，最大超限 ' + roundTo(maxExcess, 2) + ' ℃，' + couplingLabel + '），减薄速率修正系数 ×' + factor.toFixed(3) + '（+' + deltaPct.toFixed(1) + '%）')
        : (scopeText + '关联壁温测点无越限时长记录，修正系数 ×1.000（维持几何测厚基线）')
    };

    if (!object(baseTrend) || !Array.isArray(baseTrend.history) || !baseTrend.history.length || !finite(baseTrend.threshold)) {
      out.forecastAvailable = false;
      return out;
    }

    var history = baseTrend.history;
    var last = history[history.length - 1];
    var threshold = baseTrend.threshold;

    /* 分支 A：单测点行业先验模式 */
    if (baseTrend.priorBased) {
      var rateMatch = /(\d+(?:\.\d+)?)~(\d+(?:\.\d+)?)/.exec(String(baseTrend.rate || ''));
      var baseSlow = rateMatch ? Number(rateMatch[1]) : (finite(baseTrend.rateValue) ? baseTrend.rateValue * 0.6 : 0.05);
      var baseFast = rateMatch ? Number(rateMatch[2]) : (finite(baseTrend.rateValue) ? baseTrend.rateValue * 1.4 : 0.15);
      var adjSlow = baseSlow * factor, adjFast = baseFast * factor, adjMid = (adjSlow + adjFast) / 2;
      var slowY = crossYearAt(last.year, last.val, threshold, adjSlow);
      var fastY = crossYearAt(last.year, last.val, threshold, adjFast);
      var midY = crossYearAt(last.year, last.val, threshold, adjMid);
      var predPrior = (Array.isArray(baseTrend.prediction) ? baseTrend.prediction : []).map(function (pt) {
        var dt = pt.year - last.year;
        var p50 = last.val - adjMid * dt;
        var band = Math.max(0.03, (adjFast - adjSlow) * dt / 2);
        return { year:pt.year, val:roundTo(Math.max(0, p50), 2), low:roundTo(Math.max(0, p50 - band), 2), high:roundTo(Math.max(0, p50 + band), 2) };
      });
      out.forecastAvailable = true;
      out.priorBased = true;
      out.adjustedRateValue = roundTo(adjMid, 4);
      out.adjustedRateText = adjSlow.toFixed(2) + '~' + adjFast.toFixed(2) + ' mm/y（超温修正先验）';
      out.adjustedThresholdYear = finite(slowY) && finite(fastY) ? fastY.toFixed(0) + '~' + slowY.toFixed(0) + '（先验）' : '未触及（先验）';
      out.adjustedP50Year = finite(midY) ? midY.toFixed(0) + '（先验）' : '未触及';
      out.adjustedRulHours = null;
      out.adjustedRulText = '先验区间';
      out.adjustedTwoYear = twoYearWithRates(last.val, threshold, adjSlow, adjFast, 'prior');
      out.adjustedStatus = baseTrend.status;
      out.adjustedCompositeRisk = hasOvertemp && eqHours >= 2 && baseTrend.compositeRisk === '正常' ? '关注' : (baseTrend.compositeRisk || baseTrend.status);
      out.adjustedPrediction = predPrior;
      return out;
    }

    /* 分支 B：多测点实测趋势模式 */
    if (!finite(baseTrend.rateValue)) {
      out.forecastAvailable = false;
      return out;
    }
    var baseCons = Math.max(0, baseTrend.rateValue);
    var firstPred = Array.isArray(baseTrend.prediction) && baseTrend.prediction.length ? baseTrend.prediction[0] : null;
    var firstDt = firstPred && finite(firstPred.year) && firstPred.year > last.year ? (firstPred.year - last.year) : 1;
    var baseP50 = firstPred && finite(firstPred.val) ? Math.max(0, (last.val - firstPred.val) / firstDt) : baseCons;
    var baseAcc = firstPred && finite(firstPred.accelerated) ? Math.max(0, (last.val - firstPred.accelerated) / firstDt) : Math.max(baseCons * 1.35, baseP50 * 1.2, 0.001);

    // 即使历史两次测厚差为 0，若长期大幅度超温，仍按氧化微增下限保留最小修正速率提示
    var thermalCreepFloor = hasOvertemp && eqHours >= 1 ? Math.min(0.03, 0.004 * Math.log(1 + eqHours) * bestEta * kappa) : 0;
    var adjCons = Math.max(baseCons * factor, baseCons + thermalCreepFloor);
    var adjP50 = Math.max(baseP50 * factor, baseP50 + thermalCreepFloor);
    var adjAcc = Math.max(baseAcc * factor, adjCons * 1.35, adjP50 * 1.2, 0.001);

    var adjConsYear = crossYearAt(last.year, last.val, threshold, adjCons);
    var adjP50Year = crossYearAt(last.year, last.val, threshold, adjP50);
    var adjAccYear = crossYearAt(last.year, last.val, threshold, adjAcc);
    var yearsToThresh = finite(adjConsYear) ? Math.max(0, adjConsYear - last.year) : Infinity;
    var reliable = !!baseTrend.reliable;
    var adjRulHours = finite(yearsToThresh) ? Math.max(0, Math.round(yearsToThresh * 8000)) : 999999;
    var repWarn = baseTrend.replacementWarning && ['replace', 'replace-soon'].includes(baseTrend.replacementWarning.level);
    var adjStatus = repWarn ? baseTrend.replacementWarning.label : !reliable ? '数据不足' : yearsToThresh <= 1 ? '高危' : yearsToThresh <= 3 ? '预警' : yearsToThresh <= 6 ? '关注' : '正常';
    var rankMap = { '正常':1, '关注':2, '预警':3, '高危':4, '立即更换预警':4, '接近理论厚度·提前更换预警':4 };
    var riskAdd = (baseTrend.compositeSignals && finite(baseTrend.compositeSignals.riskAdditions) ? baseTrend.compositeSignals.riskAdditions : 0) + (hasOvertemp && (eqHours >= 5 || maxExcess >= 15) ? 1 : 0);
    var adjScore = Math.min(4, (rankMap[adjStatus] || 2) + riskAdd);
    var adjCompRisk = adjScore >= 4 ? '高危' : adjScore >= 3 ? '预警' : adjScore >= 2 ? '关注' : '正常';
    if (baseTrend.compositeSignals && Array.isArray(baseTrend.compositeSignals.pendingFindings) && baseTrend.compositeSignals.pendingFindings.length && adjCompRisk === '正常') {
      adjCompRisk = '待核实';
    }

    var predSeries = (Array.isArray(baseTrend.prediction) ? baseTrend.prediction : []).map(function (pt) {
      var dt = pt.year - last.year;
      var val = Math.max(0, last.val - adjP50 * dt);
      var baseVal = Math.max(0, last.val - adjCons * dt);
      var accVal = Math.max(0, last.val - adjAcc * dt);
      return {
        year: pt.year,
        val: roundTo(val, 2),
        baseline: roundTo(baseVal, 2),
        accelerated: roundTo(accVal, 2)
      };
    });

    out.forecastAvailable = true;
    out.priorBased = false;
    out.adjustedRateValue = roundTo(adjCons, 4);
    out.adjustedRateText = adjCons.toFixed(3) + ' mm/y';
    out.adjustedP50Rate = roundTo(adjP50, 4);
    out.adjustedAcceleratedRate = roundTo(adjAcc, 4);
    out.adjustedThresholdYear = reliable && finite(adjConsYear) ? adjConsYear.toFixed(1) : (finite(adjConsYear) ? adjConsYear.toFixed(1) + '（筛查）' : '未触及');
    out.adjustedP50Year = finite(adjP50Year) ? adjP50Year.toFixed(1) : '未触及';
    out.adjustedAcceleratedYear = finite(adjAccYear) ? adjAccYear.toFixed(1) : '未触及';
    out.adjustedRulHours = reliable ? adjRulHours : null;
    out.adjustedRulText = reliable ? (adjRulHours >= 999999 ? '>999,999' : adjRulHours.toLocaleString('zh-CN')) : '不可可靠预测';
    out.rulDeltaHours = reliable && finite(baseTrend.rul) && baseTrend.rul < 999999 && adjRulHours < 999999 ? (adjRulHours - baseTrend.rul) : null;
    out.adjustedTwoYear = twoYearWithRates(last.val, threshold, adjCons, adjAcc, 'measured');
    out.adjustedStatus = adjStatus;
    out.adjustedCompositeRisk = adjCompRisk;
    out.adjustedPrediction = predSeries;
    return out;
  }

  var api = { MATRIX:MATRIX, BAND_POLICY:BAND_POLICY, THERMAL_BAND_WEIGHTS:THERMAL_BAND_WEIGHTS, parseTime:parseTime, formatTime:formatTime, toInputTime:toInputTime, pointIdentity:pointIdentity, validateRegion:validateRegion, expandRegion:expandRegion, matchesRegion:matchesRegion, validateConfig:validateConfig, resolveConfig:resolveConfig, validateRecord:validateRecord, mergeIntervals:mergeIntervals, summarize:summarize, bandSummary:bandSummary, lifetimeSummary:lifetimeSummary, summarizeTube:summarizeTube, pointThermalFactor:pointThermalFactor, computeThermalCorrection:computeThermalCorrection, getConfigEffectiveTo:getConfigEffectiveTo };
  root.BTOvertemperatureCore = api;
  if (typeof globalThis !== 'undefined') globalThis.BTOvertemperatureCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
