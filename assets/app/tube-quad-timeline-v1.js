/* 单管四轨同步全寿命时间轴：超温脉冲 / 壁厚与阈值 / 硬度与材质区间 / 缺陷与换管节点 */
(() => {
  'use strict';
  const esc = v => (typeof escapeHTML === 'function' ? escapeHTML(String(v == null ? '' : v)) : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  function parseDateMs(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/^(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?/);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2] || 6), d = Number(m[3] || 15);
    if (!y || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return Date.UTC(y, mo - 1, d);
  }

  function formatMonth(ms) {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /* 汇总单管四轨数据（不改变原口径：壁厚仅用日精度同日最小，换管分界不连线，超温异步回填） */
  function buildQuadData(rawCode, thermalEvidence) {
    const code = typeof normalizedTubeCode === 'function' ? normalizedTubeCode(rawCode) : String(rawCode || '').toUpperCase();
    const posKey = typeof tubePositionKey === 'function' ? tubePositionKey(code) : code;
    const allEvents = typeof tubeEvidenceEvents === 'function' ? tubeEvidenceEvents(code) : [];
    const db = typeof userDB !== 'undefined' ? userDB : window.userDB;
    const replacements = (Array.isArray(db?.replacements) ? db.replacements : [])
      .filter(r => (r.oldCode && (typeof tubePositionKey === 'function' ? tubePositionKey(r.oldCode) : r.oldCode) === posKey) ||
                   (r.newCode && (typeof tubePositionKey === 'function' ? tubePositionKey(r.newCode) : r.newCode) === posKey))
      .map(r => ({ date: r.date, ms: parseDateMs(r.date), reason: r.reason || '更换登记' }))
      .filter(r => r.ms !== null)
      .sort((a, b) => a.ms - b.ms);
    const latestRepMs = replacements.length ? replacements[replacements.length - 1].ms : null;

    /* 轨 2：壁厚（区分换管前/后，避免跨服役期连线；仅日精度入曲线） */
    const pipeType = typeof selectedTubePipeType === 'function' ? selectedTubePipeType(code) : undefined;
    const thresholdInfo = typeof resolveMaterialTheoryThickness === 'function' ? resolveMaterialTheoryThickness(code, pipeType) : null;
    const threshold = thresholdInfo?.matched ? thresholdInfo.threshold : null;
    const thicknessPts = allEvents
      .filter(e => (typeof sameTubeMeasurement === 'function' ? sameTubeMeasurement(e.code, code) : true) &&
                   (typeof isExactInspectionDate === 'function' ? isExactInspectionDate(e.date, e.datePrecision) : /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ''))))
      .map(e => {
        const val = parseFloat(e.thickness);
        return Number.isFinite(val) && val > 0 ? { date: e.date, ms: parseDateMs(e.date), val, source: e.sourceId || e.type || '测厚' } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.ms - b.ms);

    /* 同日取最小 */
    const thByDay = new Map();
    thicknessPts.forEach(p => {
      const old = thByDay.get(p.date);
      if (!old || p.val < old.val) thByDay.set(p.date, p);
    });
    const thickness = [...thByDay.values()].sort((a, b) => a.ms - b.ms);

    /* 轨 3：硬度与材质区间 */
    const hardness = allEvents
      .filter(e => (typeof sameTubeMeasurement === 'function' ? sameTubeMeasurement(e.code, code) : true))
      .map(e => {
        const val = parseFloat(e.hardness);
        const ms = parseDateMs(e.date);
        const exact = typeof isExactInspectionDate === 'function' ? isExactInspectionDate(e.date, e.datePrecision) : /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ''));
        return Number.isFinite(val) && val > 0 && ms !== null ? { date: e.date, ms, val, exact, material: e.material || '' } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.ms - b.ms);
    const matText = hardness.at(-1)?.material || (typeof getTubeMaterialText === 'function' ? getTubeMaterialText(code) : '') || thresholdInfo?.row?.material || '';
    const hardnessRef = typeof getTubeHardnessLimit === 'function' ? getTubeHardnessLimit(code, matText) : (typeof getHardnessMaterialRef === 'function' ? getHardnessMaterialRef(matText) : null);

    /* 轨 4：缺陷与关键事件节点 */
    const nodes = [];
    allEvents.forEach(e => {
      const ms = parseDateMs(e.date);
      if (ms === null) return;
      if (['报废更换', '安装投运'].includes(e.type)) return;
      const findings = typeof classifyInspectionFindings === 'function' ? classifyInspectionFindings(e) : [];
      const confirmed = findings.filter(f => f.assertion === 'confirmed');
      const uncertain = findings.filter(f => f.assertion === 'uncertain');
      const kind = confirmed.length ? 'confirmed' : uncertain.length ? 'uncertain' : 'check';
      const label = confirmed.length ? confirmed.map(f => f.keyword).slice(0, 2).join('/') : uncertain.length ? '待核:' + uncertain[0].keyword : (e.type || '检测');
      nodes.push({ date: e.date, ms, kind, label, desc: [e.type, e.desc].filter(Boolean).join(' · ') });
    });
    replacements.forEach(r => nodes.push({ date: r.date, ms: r.ms, kind: 'replace', label: '换管', desc: `更换登记 · ${r.reason}` }));
    nodes.sort((a, b) => a.ms - b.ms);

    /* 轨 1：超温按月脉冲（仅在已有共享证据时按北京时间 UTC+8 切片，绝不假定 0 超温） */
    const otMonthly = [];
    let otStatus = 'pending';
    if (thermalEvidence) {
      const payload = thermalEvidence.evidence || thermalEvidence;
      otStatus = thermalEvidence.status || payload.status || 'no-records';
      const intervals = payload.areaSummary?.intervals || payload.summary?.intervals || [];
      if (intervals.length) {
        const BJT = 8 * 3600000;
        const byMonth = new Map();
        intervals.forEach(iv => {
          const s = Number(iv.startAt), e = Number(iv.endAt);
          if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return;
          const d = new Date(s + BJT);
          let cur = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - BJT;
          while (cur < e) {
            const cd = new Date(cur + BJT);
            const next = Date.UTC(cd.getUTCFullYear(), cd.getUTCMonth() + 1, 1) - BJT;
            const overlap = Math.min(e, next) - Math.max(s, cur);
            if (overlap > 0) byMonth.set(cur, (byMonth.get(cur) || 0) + overlap);
            cur = next;
          }
        });
        [...byMonth.entries()].sort((a, b) => a[0] - b[0]).forEach(([ms, dur]) => {
          const d = new Date(ms + BJT);
          const label = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
          otMonthly.push({ ms: ms + 15 * 86400000, label, hours: dur / 3600000 });
        });
      }
    }

    const allMs = [
      ...thickness.map(p => p.ms),
      ...hardness.map(p => p.ms),
      ...nodes.map(p => p.ms),
      ...otMonthly.map(p => p.ms)
    ];
    return { code, thickness, threshold, hardness, hardnessRef, nodes, replacements, latestRepMs, otMonthly, otStatus, allMs };
  }

  function renderSVG(data) {
    if (!data.allMs.length) {
      return '<div class="qt-empty">该管段暂无带有效日期的本地测厚、硬度或检测事件，录入后自动生成四轨同步时间轴。</div>';
    }
    const W = 880, H = 372, padL = 88, padR = 28;
    const plotW = W - padL - padR;
    let minMs = Math.min(...data.allMs), maxMs = Math.max(...data.allMs);
    if (maxMs - minMs < 90 * 86400000) {
      minMs -= 60 * 86400000;
      maxMs += 60 * 86400000;
    } else {
      const span = maxMs - minMs;
      minMs -= span * 0.06;
      maxMs += span * 0.06;
    }
    const sx = ms => padL + ((ms - minMs) / Math.max(1, maxMs - minMs)) * plotW;

    /* 4 条水平轨道纵向区间（更大气的呼吸感） */
    const t1 = { y: 26, h: 60, title: '超温脉冲', unit: 'h/月', tone: 'var(--danger)' };
    const t2 = { y: 98, h: 92, title: '壁厚趋势', unit: 'mm', tone: 'var(--accent)' };
    const t3 = { y: 202, h: 82, title: '硬度变化', unit: 'HB', tone: 'var(--warn)' };
    const t4 = { y: 296, h: 44, title: '事件节点', unit: '检/换', tone: 'var(--ok)' };
    const tracks = [t1, t2, t3, t4];

    const vTicks = [0, 0.25, 0.5, 0.75, 1].map(f => ({ f, ms: minMs + (maxMs - minMs) * f, x: sx(minMs + (maxMs - minMs) * f) }));
    const vGrid = vTicks.map(t => `<line x1="${t.x.toFixed(1)}" y1="${t1.y}" x2="${t.x.toFixed(1)}" y2="${t4.y + t4.h}" stroke="var(--line)" stroke-opacity="0.22" stroke-dasharray="3 4" />`).join('');

    const bgRects = tracks.map(t => `
      <rect x="${padL}" y="${t.y}" width="${plotW}" height="${t.h}" rx="8" fill="var(--surface-sunken)" stroke="var(--line-subtle, var(--line))" />
      <rect x="${padL}" y="${t.y + 8}" width="3.5" height="${t.h - 16}" rx="2" fill="${t.tone}" fill-opacity="0.85" />
      <text x="${padL - 10}" y="${t.y + t.h / 2 - 1}" text-anchor="end" fill="var(--text-hi)" font-size="11.5" font-weight="700">${t.title}</text>
      ${t.unit ? `<text x="${padL - 10}" y="${t.y + t.h / 2 + 13}" text-anchor="end" fill="var(--text-dim)" font-size="9.5">${t.unit}</text>` : ''}`).join('');

    /* 换管竖向分界光柱 */
    const repLines = data.replacements.map(r => {
      const rx = sx(r.ms).toFixed(1);
      return `<rect x="${(Number(rx) - 3).toFixed(1)}" y="${t1.y}" width="6" height="${t4.y + t4.h - t1.y}" fill="var(--accent)" fill-opacity="0.12" />
        <line x1="${rx}" y1="${t1.y}" x2="${rx}" y2="${t4.y + t4.h}" stroke="var(--accent)" stroke-width="1.8" stroke-dasharray="5 3" />
        <rect x="${(Number(rx) - 44).toFixed(1)}" y="4" width="88" height="17" rx="8.5" fill="var(--accent)" fill-opacity="0.16" stroke="var(--accent)" stroke-opacity="0.6" />
        <text x="${rx}" y="15.5" text-anchor="middle" fill="var(--accent)" font-size="9.5" font-weight="700">换管 ${esc(r.date)}</text>`;
    }).join('');

    /* 轨 1：超温月度脉冲 */
    let otSvg = '';
    if (data.otMonthly.length) {
      const maxH = Math.max(1, ...data.otMonthly.map(m => m.hours));
      otSvg = data.otMonthly.map((m, idx) => {
        const bh = Math.max(5, (m.hours / maxH) * (t1.h - 16));
        const bx = (sx(m.ms) - 5).toFixed(1), by = (t1.y + t1.h - bh - 5).toFixed(1);
        return `<rect class="qt-bar" style="--qt-delay:${idx * 40}ms" x="${bx}" y="${by}" width="10" height="${bh.toFixed(1)}" rx="3" fill="url(#qtOtBar)"><title>${m.label} 区域累计超温 ${m.hours.toFixed(2)} h（辅助证据）</title></rect>`;
      }).join('');
    } else {
      const msg = data.otStatus === 'unmapped' ? '该管段暂未映射超温测点（不代表零超温）'
        : data.otStatus === 'no-records' ? '关联区域暂无已核定超温记录（辅助证据）'
        : '共享温度证据按需加载（辅助证据，不折算寿命）';
      otSvg = `<text x="${padL + 16}" y="${t1.y + t1.h / 2 + 4}" fill="var(--text-dim)" font-size="11">${msg}</text>`;
    }

    /* 轨 2：壁厚实测与理论下限（渐变面积 + 换管前后分段，不连线） */
    let thSvg = '';
    if (data.thickness.length) {
      const vals = data.thickness.map(p => p.val).concat(data.threshold !== null ? [data.threshold] : []);
      const minV = Math.min(...vals) - 0.35, maxV = Math.max(...vals) + 0.35;
      const sy2 = v => t2.y + t2.h - 12 - ((v - minV) / Math.max(0.1, maxV - minV)) * (t2.h - 26);
      if (data.threshold !== null) {
        const ty = sy2(data.threshold).toFixed(1);
        thSvg += `<rect x="${padL}" y="${ty}" width="${plotW}" height="${Math.max(0, t2.y + t2.h - Number(ty)).toFixed(1)}" fill="var(--danger)" fill-opacity="0.06" />
          <line x1="${padL}" y1="${ty}" x2="${W - padR}" y2="${ty}" stroke="var(--danger)" stroke-width="1.5" stroke-dasharray="6 4" />
          <text x="${W - padR - 8}" y="${(Number(ty) - 4).toFixed(1)}" text-anchor="end" fill="var(--danger)" font-size="10" font-weight="700">理论下限 ${data.threshold}mm</text>`;
      }
      const segs = [[]];
      data.thickness.forEach(p => {
        const prev = segs[segs.length - 1].at(-1);
        if (prev && data.replacements.some(r => prev.ms < r.ms && p.ms >= r.ms)) segs.push([]);
        segs[segs.length - 1].push(p);
      });
      segs.forEach(seg => {
        if (seg.length >= 2) {
          const d = seg.map((p, i) => `${i ? 'L' : 'M'} ${sx(p.ms).toFixed(1)} ${sy2(p.val).toFixed(1)}`).join(' ');
          const area = `${d} L ${sx(seg[seg.length - 1].ms).toFixed(1)} ${(t2.y + t2.h - 4).toFixed(1)} L ${sx(seg[0].ms).toFixed(1)} ${(t2.y + t2.h - 4).toFixed(1)} Z`;
          thSvg += `<path class="qt-area" d="${area}" fill="url(#qtThArea)" /><path class="qt-line" d="${d}" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" filter="url(#qtGlow)" />`;
        }
      });
      thSvg += data.thickness.map((p, idx) => {
        const cx = sx(p.ms).toFixed(1), cy = sy2(p.val).toFixed(1);
        const low = data.threshold !== null && p.val <= data.threshold;
        return `<g class="qt-pt" style="--qt-delay:${idx * 65}ms" data-qt-tip="${esc(`${p.date} · 壁厚实测 ${p.val} mm` + (data.threshold !== null ? `（理论下限 ${data.threshold} mm，裕量 ${(p.val - data.threshold >= 0 ? '+' : '')}${(p.val - data.threshold).toFixed(2)} mm）` : ''))}">
          <title>${p.date} 壁厚 ${p.val}mm</title>
          ${low ? `<circle class="qt-pulse" cx="${cx}" cy="${cy}" r="9" fill="none" stroke="var(--danger)" stroke-width="1.5" />` : ''}
          <circle cx="${cx}" cy="${cy}" r="5" fill="${low ? 'var(--danger)' : 'var(--accent)'}" stroke="var(--bg-1)" stroke-width="2" />
          <text x="${cx}" y="${(Number(cy) - 9).toFixed(1)}" text-anchor="middle" fill="${low ? 'var(--danger)' : 'var(--text-hi)'}" font-size="10.5" font-weight="700">${p.val}</text>
        </g>`;
      }).join('');
    } else {
      thSvg = `<text x="${padL + 16}" y="${t2.y + t2.h / 2 + 4}" fill="var(--text-dim)" font-size="11">暂无日精度实测壁厚（月精度记录可在下方明细核对）</text>`;
    }

    /* 轨 3：硬度实测与材质参考带 */
    let hbSvg = '';
    if (data.hardness.length) {
      const vals = data.hardness.map(p => p.val).concat(data.hardnessRef ? [data.hardnessRef.low, data.hardnessRef.high] : []);
      const minV = Math.min(...vals) - 12, maxV = Math.max(...vals) + 12;
      const sy3 = v => t3.y + t3.h - 12 - ((v - minV) / Math.max(1, maxV - minV)) * (t3.h - 24);
      if (data.hardnessRef) {
        const yHi = sy3(data.hardnessRef.high), yLo = sy3(data.hardnessRef.low);
        hbSvg += `<rect x="${padL}" y="${yHi.toFixed(1)}" width="${plotW}" height="${Math.max(3, yLo - yHi).toFixed(1)}" fill="var(--ok)" fill-opacity="0.13" stroke="var(--ok)" stroke-opacity="0.35" stroke-dasharray="4 3" />
          <text x="${W - padR - 8}" y="${(yHi + 12).toFixed(1)}" text-anchor="end" fill="var(--ok)" font-size="10" font-weight="700">${esc(data.hardnessRef.label)} ${data.hardnessRef.low}~${data.hardnessRef.high}HB</text>`;
      }
      const exactPts = data.hardness.filter(p => p.exact);
      if (exactPts.length >= 2) {
        const d = exactPts.map((p, i) => `${i ? 'L' : 'M'} ${sx(p.ms).toFixed(1)} ${sy3(p.val).toFixed(1)}`).join(' ');
        hbSvg += `<path class="qt-line" d="${d}" fill="none" stroke="var(--warn)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />`;
      }
      hbSvg += data.hardness.map((p, idx) => {
        const cx = sx(p.ms).toFixed(1), cy = sy3(p.val).toFixed(1);
        const out = data.hardnessRef && (p.val > data.hardnessRef.high || p.val < data.hardnessRef.low);
        return `<g class="qt-pt" style="--qt-delay:${idx * 65}ms" data-qt-tip="${esc(`${p.date}${p.exact ? '' : '（月精度）'} · 硬度实测 ${p.val} HB` + (data.hardnessRef ? `（${data.hardnessRef.label} 参考 ${data.hardnessRef.low}~${data.hardnessRef.high} HB）` : ''))}">
          <title>${p.date}${p.exact ? '' : '(月精度)'} 硬度 ${p.val}HB</title>
          ${out ? `<circle class="qt-pulse" cx="${cx}" cy="${cy}" r="9" fill="none" stroke="var(--danger)" stroke-width="1.5" />` : ''}
          <circle cx="${cx}" cy="${cy}" r="5" fill="${out ? 'var(--danger)' : 'var(--warn)'}" stroke="var(--bg-1)" stroke-width="2" />
          <text x="${cx}" y="${(Number(cy) - 9).toFixed(1)}" text-anchor="middle" fill="${out ? 'var(--danger)' : 'var(--text-hi)'}" font-size="10.5" font-weight="700">${p.val}</text>
        </g>`;
      }).join('');
    } else {
      hbSvg = `<text x="${padL + 16}" y="${t3.y + t3.h / 2 + 4}" fill="var(--text-dim)" font-size="11">暂无硬度实测记录</text>`;
    }

    /* 轨 4：缺陷/检修/换管节点 */
    const nodeSvg = data.nodes.map((n, idx) => {
      const cx = sx(n.ms).toFixed(1), cy = (t4.y + 16).toFixed(1);
      const color = n.kind === 'confirmed' ? 'var(--danger)' : n.kind === 'uncertain' ? 'var(--warn)' : n.kind === 'replace' ? 'var(--accent)' : 'var(--ok)';
      return `<g class="qt-pt" style="--qt-delay:${idx * 50}ms" data-qt-tip="${esc(`${n.date} · ${n.desc}`)}"><title>${esc(`${n.date} | ${n.desc}`)}</title><circle cx="${cx}" cy="${cy}" r="6" fill="${color}" stroke="var(--bg-1)" stroke-width="2" /><text x="${cx}" y="${(t4.y + t4.h - 6).toFixed(1)}" text-anchor="middle" fill="var(--text-hi)" font-size="9" font-weight="600">${esc(n.label.slice(0, 6))}</text></g>`;
    }).join('');

    /* 底部共享时间刻度 */
    const ticks = vTicks.map(t => `<text x="${t.x.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--text-dim)" font-size="10.5" font-weight="600">${formatMonth(t.ms)}</text>`).join('');

    return `<svg class="qt-svg" viewBox="0 0 ${W} ${H}" data-min-ms="${minMs}" data-max-ms="${maxMs}" data-pad-l="${padL}" data-pad-r="${padR}" data-w="${W}" role="img" aria-label="${esc(data.code)} 四轨同步全寿命时间轴">
      <defs>
        <linearGradient id="qtThArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:var(--accent)" stop-opacity="0.26" />
          <stop offset="100%" style="stop-color:var(--accent)" stop-opacity="0.01" />
        </linearGradient>
        <linearGradient id="qtOtBar" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:var(--danger)" stop-opacity="0.95" />
          <stop offset="100%" style="stop-color:var(--warn)" stop-opacity="0.7" />
        </linearGradient>
        <filter id="qtGlow" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="1.6" result="b" />
          <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      ${bgRects}${vGrid}${repLines}${otSvg}${thSvg}${hbSvg}${nodeSvg}${ticks}
      <line class="qt-crosshair" x1="${padL}" y1="${t1.y}" x2="${padL}" y2="${t4.y + t4.h}" stroke="var(--accent)" stroke-width="1.3" stroke-dasharray="4 3" opacity="0" pointer-events="none" />
    </svg>`;
  }

  /* 计算当前服役期的换管判定与 4 轨直观状态胶囊（严格沿用现有工程红线，绝不私自造分） */
  function buildVerdict(data) {
    const curTh = data.latestRepMs !== null
      ? data.thickness.filter(p => p.ms >= data.latestRepMs)
      : data.thickness;
    const latestTh = curTh.at(-1) || null;
    const margin = latestTh && data.threshold !== null ? (latestTh.val - data.threshold) : null;

    const curHb = data.latestRepMs !== null
      ? data.hardness.filter(p => p.ms >= data.latestRepMs)
      : data.hardness;
    const latestHb = curHb.at(-1) || null;
    const hbOut = latestHb && data.hardnessRef
      ? (latestHb.val > data.hardnessRef.high ? 'high' : latestHb.val < data.hardnessRef.low ? 'low' : 'normal')
      : 'unknown';

    const curNodes = data.latestRepMs !== null
      ? data.nodes.filter(n => n.ms >= data.latestRepMs && n.kind !== 'replace')
      : data.nodes.filter(n => n.kind !== 'replace');
    const confirmed = curNodes.filter(n => n.kind === 'confirmed');
    const uncertain = curNodes.filter(n => n.kind === 'uncertain');

    const otHours = data.otMonthly.reduce((sum, m) => sum + m.hours, 0);

    let level = 'ok', badge = '状态正常 · 持续跟踪', action = '当前服役期未触发换管或异常预警，按周期常规复测即可。';
    const reasons = [];
    if (margin !== null && margin <= 0) {
      level = 'danger'; badge = '建议下次停炉更换';
      reasons.push(`壁厚已触阈（裕量 ${margin.toFixed(2)} mm）`);
    }
    if (confirmed.length) {
      level = 'danger'; badge = '建议下次停炉更换 / 割管';
      reasons.push(`检出确认缺陷（${confirmed.map(c => c.label).slice(0, 2).join('、')}）`);
    }
    if (level !== 'danger') {
      if (margin !== null && margin <= 0.20 + 1e-9) {
        level = 'warn'; badge = '提前更换预警 · 纳入停炉计划';
        reasons.push(`壁厚逼近下限（+${margin.toFixed(2)} mm）`);
      }
      if (hbOut === 'high' || hbOut === 'low') {
        level = 'warn'; if (badge.startsWith('状态正常')) badge = '重点复核 · 建议金相/割管';
        reasons.push(hbOut === 'high' ? `硬度超上限（${latestHb.val} HB）` : `硬度偏低软化（${latestHb.val} HB）`);
      }
      if (uncertain.length) {
        level = 'warn'; if (badge.startsWith('状态正常')) badge = '重点复核 · 待核实观察';
        reasons.push(`存在待核实项（${uncertain[0].label}）`);
      }
    } else {
      if (hbOut === 'high') reasons.push(`叠加硬度超上限（${latestHb.val} HB）`);
      else if (hbOut === 'low') reasons.push(`叠加硬度软化（${latestHb.val} HB）`);
    }
    if (!reasons.length && !latestTh && !latestHb && !curNodes.length) {
      level = 'idle'; badge = '证据不足 · 待补测基准';
      action = '当前服役期缺少日精度测厚、硬度或检测记录，暂无法判定换管需求。';
    } else if (reasons.length) {
      action = reasons.join(' · ') + (otHours > 0 ? ` · 区域累计超温 ${otHours.toFixed(1)} h（辅助归因）` : '');
    }

    const pills = [
      {
        track: '① 超温',
        val: otHours > 0 ? `${otHours.toFixed(1)} h` : (data.otStatus === 'unmapped' ? '未映射' : '无记录'),
        tone: otHours > 0 ? 'warn' : 'idle',
        sub: otHours > 0 ? `${data.otMonthly.length} 个月有脉冲` : '辅助证据'
      },
      {
        track: '② 壁厚',
        val: latestTh ? `${latestTh.val} mm` : '无日精度',
        tone: margin !== null ? (margin <= 0 ? 'danger' : margin <= 0.20 + 1e-9 ? 'warn' : 'ok') : 'idle',
        sub: margin !== null ? `裕量 ${margin >= 0 ? '+' : ''}${margin.toFixed(2)} mm` : (data.threshold !== null ? `下限 ${data.threshold} mm` : '未匹配下限')
      },
      {
        track: '③ 硬度',
        val: latestHb ? `${latestHb.val} HB` : '无记录',
        tone: hbOut === 'high' || hbOut === 'low' ? 'danger' : hbOut === 'normal' ? 'ok' : 'idle',
        sub: data.hardnessRef ? `${data.hardnessRef.low}~${data.hardnessRef.high} HB` : '无材质参考'
      },
      {
        track: '④ 缺陷/事件',
        val: confirmed.length ? `确认 ${confirmed.length} 项` : uncertain.length ? `待核 ${uncertain.length} 项` : `${curNodes.length} 条记录`,
        tone: confirmed.length ? 'danger' : uncertain.length ? 'warn' : curNodes.length ? 'ok' : 'idle',
        sub: data.replacements.length ? `历史换管 ${data.replacements.length} 次` : '当前服役期'
      }
    ];
    return { level, badge, action, pills };
  }

  function renderVerdictHTML(data) {
    const v = buildVerdict(data);
    return `
      <div class="qt-verdict qt-v-${v.level}">
        <div class="qt-v-main">
          <span class="qt-v-dot" aria-hidden="true"></span>
          <strong class="qt-v-badge">${esc(v.badge)}</strong>
          <span class="qt-v-reason">${esc(v.action)}</span>
        </div>
        <div class="qt-v-pills">${v.pills.map(p => `<div class="qt-pill qt-p-${p.tone}"><span>${esc(p.track)}</span><b>${esc(p.val)}</b><small>${esc(p.sub)}</small></div>`).join('')}</div>
      </div>`;
  }

  function bindCrosshair(panel) {
    const svg = panel?.querySelector('.qt-svg');
    if (!svg || svg.dataset.qtBound === '1') return;
    svg.dataset.qtBound = '1';
    const guide = svg.querySelector('.qt-crosshair');
    const readout = panel.querySelector('.qt-readout');
    const minMs = Number(svg.dataset.minMs), maxMs = Number(svg.dataset.maxMs);
    const padL = Number(svg.dataset.padL || 88), padR = Number(svg.dataset.padR || 28), W = Number(svg.dataset.w || 880);
    const plotW = W - padL - padR;

    svg.addEventListener('pointermove', e => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const x = ((e.clientX - rect.left) / rect.width) * W;
      if (x < padL || x > W - padR) {
        if (guide) guide.setAttribute('opacity', '0');
        return;
      }
      if (guide) {
        guide.setAttribute('x1', x.toFixed(1));
        guide.setAttribute('x2', x.toFixed(1));
        guide.setAttribute('opacity', '0.85');
      }
      if (readout && Number.isFinite(minMs) && Number.isFinite(maxMs)) {
        const ms = minMs + ((x - padL) / Math.max(1, plotW)) * (maxMs - minMs);
        const target = e.target.closest('[data-qt-tip]');
        readout.textContent = target ? target.getAttribute('data-qt-tip') : `时间准星：${formatMonth(ms)}（移动或悬停在数据点上查看精准记录）`;
      }
    });
    svg.addEventListener('pointerleave', () => {
      if (guide) guide.setAttribute('opacity', '0');
    });
  }

  function renderHTML(code) {
    const data = buildQuadData(code, null);
    return `<div class="qt-panel" data-qt-code="${esc(data.code)}">
      <div class="qt-head">
        <div><span class="qt-kicker">QUAD-TRACK LIFECYCLE · 四轨同步诊断</span><h4>${esc(data.code)} · 超温 / 壁厚 / 硬度 / 事件同步时间轴</h4></div>
        <span class="qt-sub">换管竖线分隔服役期，换前换后不连线</span>
      </div>
      <div class="qt-verdict-host">${renderVerdictHTML(data)}</div>
      <div class="qt-canvas">${renderSVG(data)}</div>
      <div class="qt-readout">移动鼠标扫描时间轴，或悬停数据点查看精准实测与缺陷依据。</div>
    </div>`;
  }

  async function hydrateThermal(root = document) {
    const panels = root.querySelectorAll('.qt-panel[data-qt-code]');
    for (const panel of panels) {
      bindCrosshair(panel);
      if (!window.BTTemperatureEvidence?.load) continue;
      if (panel.dataset.qtHydrated === '1') continue;
      panel.dataset.qtHydrated = '1';
      const code = panel.dataset.qtCode;
      try {
        const ev = await window.BTTemperatureEvidence.load(code);
        if (!panel.isConnected) continue;
        const data = buildQuadData(code, ev);
        const canvas = panel.querySelector('.qt-canvas');
        const vHost = panel.querySelector('.qt-verdict-host');
        if (vHost) vHost.innerHTML = renderVerdictHTML(data);
        if (canvas) canvas.innerHTML = renderSVG(data);
        bindCrosshair(panel);
      } catch { /* 静默保留本地三轨 */ }
    }
  }

  window.BTQuadTimeline = { buildQuadData, buildVerdict, renderSVG, renderHTML, hydrateThermal };
})();
