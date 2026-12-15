import { bounded, MAX_ROWS, pagination, rows, stmt } from './_shared.mjs';

// Count and data (including all related versions) must see the same snapshot.
async function readBatch(context, statements) {
  const start = performance.now();
  const result = await context.db.batch(statements);
  context.dbMs = performance.now() - start;
  return result.map(rows);
}

const where = clauses => clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
const payload = row => JSON.parse(row.payload);
const inSystem = `EXISTS (SELECT 1 FROM json_each(c.payload, '$.regions') AS region
                          WHERE json_extract(region.value, '$.sys') = ?)`;

function pointIds(column, ids, clauses, args) {
  if (ids.length === 1) {
    clauses.push(`${column} = ?`);
    args.push(ids[0]);
  } else if (ids.length) {
    // Even 100 ids plus every optional filter fit within D1's 100 binds.
    clauses.push(`${column} IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(ids));
  }
}

// SQLite lower() only folds ASCII. Include uppercase forms of non-ASCII
// letters in the pattern, escaping GLOB syntax so user input stays literal.
function keywordPattern(q) {
  let pattern = '*';
  for (const ch of q) {
    const upper = ch.toUpperCase();
    if ('*?['.includes(ch)) pattern += `[${ch}]`;
    else if (ch === 'k') pattern += '[kK]';
    else if (ch === 'ß') pattern += '[ßẞ]';
    else if (ch > '\x7f' && upper !== ch && upper.toLowerCase() === ch) pattern += `[${ch}${upper}]`;
    else pattern += ch;
  }
  return pattern + '*';
}

function pointQuery(filter) {
  const clauses = [], args = [];
  pointIds('p.id', filter.pointIds, clauses, args);
  if (filter.unit) { clauses.push('p.unit = ?'); args.push(filter.unit); }
  if (filter.active !== undefined) { clauses.push('p.active = ?'); args.push(Number(filter.active)); }
  if (filter.q) {
    const fields = ['p.id', 'p.tag', "json_extract(p.payload, '$.name')", "json_extract(p.payload, '$.location')"];
    const pattern = keywordPattern(filter.q);
    clauses.push('(' + fields.map(field => `lower(${field}) GLOB ?`).join(' OR ') + ')');
    args.push(...fields.map(() => pattern));
  }
  // A point can match any historical version. Its returned configs are never restricted to this system.
  if (filter.sys) {
    clauses.push(`EXISTS (SELECT 1 FROM temperature_configs c WHERE c.point_id = p.id AND ${inSystem})`);
    args.push(filter.sys);
  }
  return { table: 'temperature_points p', clauses, args };
}

function recordQuery(filter) {
  const clauses = [], args = [];
  // The composite FK makes the record's exact configuration sufficient for sys.
  if (filter.unit || filter.active !== undefined || filter.q) {
    const points = pointQuery({ ...filter, sys: '' });
    clauses.push(`r.point_id IN (SELECT p.id FROM ${points.table}${where(points.clauses)})`);
    args.push(...points.args);
  } else {
    pointIds('r.point_id', filter.pointIds, clauses, args);
  }
  if (!filter.includeVoid) clauses.push("r.status = 'active'");
  if (filter.to !== undefined) { clauses.push('r.start_at < ?'); args.push(filter.to); }
  if (filter.from !== undefined) {
    clauses.push(`((r.kind = 'observation' AND r.start_at >= ?) OR
                   (r.kind = 'interval' AND (r.end_at IS NULL OR r.end_at > ?)))`);
    args.push(filter.from, filter.from);
  }
  if (filter.sys) {
    clauses.push(`EXISTS (SELECT 1 FROM temperature_configs c WHERE c.id = r.config_id AND ${inSystem})`);
    args.push(filter.sys);
  }
  // Without statistics SQLite may walk every active record in id order for a single point.
  const index = filter.pointIds.length ? ' INDEXED BY idx_temperature_records_point_time' : '';
  return { table: 'temperature_records r' + index, clauses, args };
}

export async function queryPage(context, filter, records = false) {
  const { db } = context;
  const { cursor, finish } = await pagination(filter);
  const { table, clauses, args } = records ? recordQuery(filter) : pointQuery(filter);
  const count = stmt(db, `SELECT count(*) AS total FROM ${table}${where(clauses)}`, ...args);
  if (cursor) { clauses.push('id > ?'); args.push(cursor.id); }
  // Materialize only limit+1 results. Limit before deduplicating point ids so the
  // lookahead row can never add a point or version to the client's page.
  const page = stmt(db, `WITH page AS MATERIALIZED (
      SELECT id, ${records ? 'point_id' : 'id'} AS pid, payload FROM ${table}${where(clauses)} ORDER BY id LIMIT ?
    ), ids AS MATERIALIZED (SELECT pid FROM page ORDER BY id LIMIT ?)
    SELECT 'item' AS section, payload, id AS sort_key, 0 AS revision, 0 AS ordinal FROM page
    ${records ? `UNION ALL SELECT 'point', payload, rowid, 0, 0 FROM temperature_points WHERE id IN (SELECT pid FROM ids)` : ''}
    UNION ALL SELECT 'config', payload, ${records ? 'rowid, 0' : 'effective_from, revision'}, rowid
      FROM temperature_configs WHERE point_id IN (SELECT pid FROM ids)
    ORDER BY section, sort_key, revision, ordinal`, ...args, filter.limit + 1, filter.limit);
  const [[{ total }], result] = await readBatch(context, [count, page]);
  const groups = { item: [], point: [], config: [] };
  for (const row of result) groups[row.section].push(payload(row));
  return { ...finish(groups.item, total), ...(records ? { points: groups.point } : {}), configs: groups.config, serverTime: context.now };
}

export async function queryHistory(context, filter, entityId) {
  const { db } = context;
  const { cursor, finish } = await pagination(filter, true);
  // Disjoint branches let SQLite merge both ordered indexes, including events
  // whose entity_id and point_id coincide exactly once.
  const byEntity = 'FROM temperature_audit WHERE entity_id = ?';
  const byPoint = 'FROM temperature_audit WHERE point_id = ? AND entity_id <> ?';
  const count = stmt(db, `SELECT (SELECT count(*) ${byEntity}) + (SELECT count(*) ${byPoint}) AS total`, entityId, entityId, entityId);
  const seek = cursor ? ' AND (at, id) < (?, ?)' : '';
  const args = cursor ? [cursor.at, cursor.id] : [];
  const page = stmt(db, `SELECT * ${byEntity}${seek} UNION ALL SELECT * ${byPoint}${seek}
    ORDER BY at DESC, id DESC LIMIT ?`, entityId, ...args, entityId, entityId, ...args, filter.limit + 1);
  const [[{ total }], events] = await readBatch(context, [count, page]);
  const items = events.map(row => ({
    id: row.id, entityId: row.entity_id, pointId: row.point_id, entityType: row.entity_type, action: row.action,
    before: row.before_json === null ? null : JSON.parse(row.before_json), after: JSON.parse(row.after_json),
    reason: row.reason, actor: row.actor, at: row.at, requestId: row.request_id
  }));
  return { ...finish(items, total), serverTime: context.now };
}

export async function summaryData(context, filter) {
  // Apply only scope filters here. The core needs every version and all active
  // history for commissioning, installation clipping and area evidence.
  const points = pointQuery(filter);
  const records = recordQuery({ ...filter, from: undefined, to: undefined, includeVoid: false });
  const pointSource = `FROM ${points.table}${where(points.clauses)}`;
  const versions = points.clauses.length ? ` WHERE point_id IN (SELECT p.id ${pointSource})` : '';
  const select = (source, args) => stmt(context.db, `SELECT payload ${source} ORDER BY rowid LIMIT ?`, ...args, MAX_ROWS + 1);
  const sets = await readBatch(context, [
    select(pointSource, points.args), select('FROM temperature_configs' + versions, points.args),
    select(`FROM ${records.table}${where(records.clauses)}`, records.args)
  ]);
  const [pointList, configs, recordList] = sets.map(set => bounded(set).map(payload));
  return { points: pointList, configs, records: recordList };
}
