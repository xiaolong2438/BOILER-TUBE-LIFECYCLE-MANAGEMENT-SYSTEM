import { endpoint, readWrite, snapshot, stmt, rows, audit, core, fail } from './_shared.mjs';
import '../../../assets/app/overtemperature-iplat-seed-v1.js';

const BATCH_CHUNK = 60;

async function runBatches(db, statements) {
  for (let i = 0; i < statements.length; i += BATCH_CHUNK) {
    const slice = statements.slice(i, i + BATCH_CHUNK);
    const res = await db.batch(slice);
    res.forEach(rows);
  }
}

export const onRequestPost = endpoint(async context => {
  const tx = await readWrite(context);
  if (tx.previous) return tx.previous;
  const seedApi = globalThis.BTOvertemperatureSeed;
  if (!seedApi || typeof seedApi.getSnapshot !== 'function') {
    fail(503, 'SEED_UNAVAILABLE', 'iplat_hourly 预置超温基线模块不可用');
  }
  const seed = seedApi.getSnapshot();
  const data = await snapshot(tx.db, true);

  const pointByKey = new Map();
  data.points.forEach(p => {
    const key = core().pointIdentity(p);
    if (key) pointByKey.set(key, p);
  });
  const configsByPoint = new Map();
  data.configs.forEach(c => {
    if (!configsByPoint.has(c.pointId)) configsByPoint.set(c.pointId, []);
    configsByPoint.get(c.pointId).push(c);
  });
  const existingIntervals = new Set();
  const existingRecordIds = new Set();
  data.records.forEach(r => {
    existingRecordIds.add(r.id);
    if (r.kind === 'interval' && r.status === 'active') {
      existingIntervals.add(`${r.pointId}|${r.startAt}|${r.endAt}`);
    }
  });

  const seedConfigByPoint = new Map(seed.configs.map(c => [c.pointId, c]));
  const pointIdMap = new Map(); // seedPointId -> actualPoint
  const statements = [];
  let createdPoints = 0, createdConfigs = 0, upgradedMappings = 0, createdRecords = 0, skippedRecords = 0;

  for (const sp of seed.points) {
    const key = core().pointIdentity(sp);
    const sc = seedConfigByPoint.get(sp.id);
    let actualPoint = pointByKey.get(key);

    if (!actualPoint) {
      actualPoint = {
        ...sp,
        createdAt: tx.now,
        updatedAt: tx.now,
        createdBy: tx.actor,
        updatedBy: tx.actor
      };
      pointByKey.set(key, actualPoint);
      statements.push(
        stmt(
          tx.db,
          'INSERT INTO temperature_points (id, unit, tag, measurement_type, active, revision, records_version, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
          actualPoint.id, actualPoint.unit, actualPoint.tag, actualPoint.measurementType,
          actualPoint.active ? 1 : 0, actualPoint.revision, tx.now, tx.now, JSON.stringify(actualPoint)
        ),
        audit(tx, 'point', null, actualPoint, '同步 iplat_hourly 测点台账')
      );
      createdPoints += 1;

      if (sc) {
        const cfg = { ...sc, pointId: actualPoint.id, createdAt: tx.now, createdBy: tx.actor };
        const checked = core().validateConfig(cfg, actualPoint, [], []);
        if (checked.ok) {
          const finalCfg = { ...cfg, ...checked.value };
          configsByPoint.set(actualPoint.id, [finalCfg]);
          statements.push(
            stmt(
              tx.db,
              'INSERT INTO temperature_configs (id, point_id, effective_from, revision, payload) VALUES (?, ?, ?, ?, ?)',
              finalCfg.id, finalCfg.pointId, finalCfg.effectiveFrom, finalCfg.revision, JSON.stringify(finalCfg)
            ),
            audit(tx, 'config', null, finalCfg, '同步 iplat_hourly 限值与就近排屏映射')
          );
          createdConfigs += 1;
        }
      }
    } else if (sc && sc.mappingConfirmed) {
      const existingCfgs = configsByPoint.get(actualPoint.id) || [];
      const hasMapped = existingCfgs.some(c => c.mappingConfirmed && Array.isArray(c.regions) && c.regions.length);
      if (!hasMapped) {
        const maxRev = existingCfgs.reduce((m, c) => Math.max(m, c.revision || 0), 0);
        const maxEff = existingCfgs.reduce((m, c) => Math.max(m, c.effectiveFrom || 0), sc.effectiveFrom - 1000);
        const candidateEff = existingCfgs.length ? maxEff + 1000 : sc.effectiveFrom;
        const nextCfg = {
          ...sc,
          id: `${sc.id}-r${maxRev + 1}`,
          pointId: actualPoint.id,
          revision: maxRev + 1,
          effectiveFrom: candidateEff,
          createdAt: tx.now,
          createdBy: tx.actor
        };
        const ptRecords = data.records.filter(r => r.pointId === actualPoint.id);
        const checked = core().validateConfig(nextCfg, actualPoint, existingCfgs, ptRecords);
        if (checked.ok) {
          const finalCfg = { ...nextCfg, ...checked.value };
          existingCfgs.push(finalCfg);
          configsByPoint.set(actualPoint.id, existingCfgs);
          statements.push(
            stmt(
              tx.db,
              'INSERT INTO temperature_configs (id, point_id, effective_from, revision, payload) VALUES (?, ?, ?, ?, ?)',
              finalCfg.id, finalCfg.pointId, finalCfg.effectiveFrom, finalCfg.revision, JSON.stringify(finalCfg)
            ),
            audit(tx, 'config', null, finalCfg, '补充 iplat_hourly 就近排屏映射')
          );
          upgradedMappings += 1;
        }
      }
    }
    pointIdMap.set(sp.id, actualPoint);
  }

  const touchedPoints = new Set();
  for (const sr of seed.records) {
    const actualPoint = pointIdMap.get(sr.pointId);
    if (!actualPoint) { skippedRecords += 1; continue; }
    const fp = `${actualPoint.id}|${sr.startAt}|${sr.endAt}`;
    if (existingIntervals.has(fp)) { skippedRecords += 1; continue; }
    const ptConfigs = configsByPoint.get(actualPoint.id) || [];
    const activeCfg = core().resolveConfig(ptConfigs, actualPoint.id, sr.startAt);
    if (!activeCfg) { skippedRecords += 1; continue; }
    let recId = actualPoint.id === sr.pointId ? sr.id : `${sr.id}-${actualPoint.id.slice(-6)}`;
    if (existingRecordIds.has(recId)) { skippedRecords += 1; continue; }

    const candidate = {
      ...sr,
      id: recId,
      pointId: actualPoint.id,
      configId: activeCfg.id,
      createdAt: tx.now,
      updatedAt: tx.now,
      createdBy: tx.actor,
      updatedBy: tx.actor
    };
    const checked = core().validateRecord(candidate, actualPoint, ptConfigs, tx.now);
    if (!checked.ok) { skippedRecords += 1; continue; }
    const finalRec = { ...candidate, ...checked.value };
    existingIntervals.add(fp);
    existingRecordIds.add(recId);
    touchedPoints.add(actualPoint.id);
    statements.push(
      stmt(
        tx.db,
        'INSERT INTO temperature_records (id, point_id, config_id, kind, start_at, end_at, status, revision, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        finalRec.id, finalRec.pointId, finalRec.configId, finalRec.kind, finalRec.startAt, finalRec.endAt,
        finalRec.status, finalRec.revision, tx.now, tx.now, JSON.stringify(finalRec)
      )
    );
    createdRecords += 1;
  }

  for (const pid of touchedPoints) {
    statements.push(stmt(tx.db, 'UPDATE temperature_points SET records_version = records_version + 1, updated_at = ? WHERE id = ?', tx.now, pid));
  }

  if (statements.length) await runBatches(tx.db, statements);

  const response = {
    ok: true,
    source: seed.meta,
    createdPoints,
    createdConfigs,
    upgradedMappings,
    createdRecords,
    skippedRecords,
    serverTime: tx.now
  };
  await runBatches(tx.db, [
    stmt(
      tx.db,
      'INSERT INTO temperature_requests (request_id, actor, fingerprint, response_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      tx.requestId, tx.actor, tx.fingerprint, JSON.stringify(response), 200, tx.now
    )
  ]);
  return response;
});
