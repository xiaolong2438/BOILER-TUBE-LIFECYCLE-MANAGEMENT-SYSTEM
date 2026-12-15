#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""从 D:/本地数据/iplat_hourly 同步 1#/2# 机组完整超温测点、就近管排映射及全部超温事件数据。

生成产物：
1. assets/app/overtemperature-iplat-seed-v1.js — 前后端共用的轻量预置基线模块（BTOvertemperatureSeed）
2. data/temperature-points/基础温度测点台账.csv & .xlsx — 260 个真实 DCS 测点完整台账
3. data/temperature-points/各测点累计超温汇总_2025-07_2026-11.csv — 各测点累计超温与分档时长汇总
4. data/temperature-points/超温事件明细_2025-07_2026-11.csv — 1#/2# 机全量 AFOL0203 超温事件明细
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_IPLAT_DIR = Path("D:/本地数据/iplat_hourly")
OUT_DATA_DIR = ROOT / "data" / "temperature-points"
OUT_SEED_JS = ROOT / "assets" / "app" / "overtemperature-iplat-seed-v1.js"

CST = timezone(timedelta(hours=8))
BASELINE_EFFECTIVE_MS = int(datetime(2000, 1, 1, 0, 0, 0, tzinfo=CST).timestamp() * 1000)
SEED_TIMESTAMP_MS = int(datetime(2026, 12, 5, 12, 0, 0, tzinfo=CST).timestamp() * 1000)

REGION_KEYS = [
    "sys", "comp", "wall", "spaces", "posFrom", "posTo", "pos2From", "pos2To",
    "tubeFrom", "tubeTo", "dirs", "parts", "corners", "layers", "nozzles",
]

# 受热面分组元数据与矩阵规模（与 overtemperature-core-v1.js MATRIX 严格一致）
GROUP_META = {
    "汽包外壁壁温": {
        "type": "other", "type_label": "其他测量", "sys": "", "comps": [],
        "p_max": None, "surface": "汽包", "equipment": "汽包外壁", "limit": None,
    },
    "饱和蒸汽管壁温": {
        "type": "other", "type_label": "其他测量", "sys": "", "comps": [],
        "p_max": None, "surface": "饱和蒸汽连接管", "equipment": "锅筒汽侧连接管", "limit": None,
    },
    "前包墙顶棚金属温度": {
        "type": "other", "type_label": "其他测量", "sys": "", "comps": [],
        "p_max": None, "surface": "前包墙顶棚", "equipment": "顶棚管壁", "limit": None,
    },
    "汽包集中下水管壁温度": {
        "type": "other", "type_label": "其他测量", "sys": "", "comps": [],
        "p_max": None, "surface": "集中下降管", "equipment": "锅筒水侧集中下水管", "limit": None,
    },
    "低温过热器出口集箱管壁温度": {
        "type": "header_wall", "type_label": "集箱壁温", "sys": "DGRQ", "comps": ["GQ"],
        "p_max": 112, "surface": "低温过热器", "equipment": "出口集箱", "limit": 472,
    },
    "全大屏过热器出口壁温": {
        "type": "tube_wall", "type_label": "管壁温度", "sys": "DPGRQ", "comps": ["GQ"],
        "p_max": 6, "surface": "全大屏过热器", "equipment": "出口管壁", "limit": 498,
    },
    "后屏过热器管壁温度": {
        "type": "tube_wall", "type_label": "管壁温度", "sys": "PSGRQ", "comps": ["GQ"],
        "p_max": 21, "surface": "后屏过热器", "equipment": "管壁", "limit": 554,
    },
    "高温过热器出口集箱管壁温度": {
        "type": "header_wall", "type_label": "集箱壁温", "sys": "GGRQ", "comps": ["GQ", "EXOUT", "EXIN"],
        "p_max": 32, "surface": "高温过热器", "equipment": "出口集箱", "limit": 568,
    },
    "低温再热器出口集箱管壁温度": {
        "type": "header_wall", "type_label": "集箱壁温", "sys": "DZRQ", "comps": ["GQ"],
        "p_max": 112, "surface": "低温再热器", "equipment": "出口集箱", "limit": 522,
    },
    "高温再热器出口集箱管壁温度": {
        "type": "header_wall", "type_label": "集箱壁温", "sys": "GZRQ", "comps": ["GQ"],
        "p_max": 64, "surface": "高温再热器", "equipment": "出口集箱", "limit": 578,
    },
    "过热蒸汽温度": {
        "type": "steam", "type_label": "蒸汽温度", "sys": "", "comps": [],
        "p_max": None, "surface": "主蒸汽", "equipment": "过热蒸汽管道", "limit": 546,
    },
    "高温再热蒸汽温度": {
        "type": "steam", "type_label": "蒸汽温度", "sys": "", "comps": [],
        "p_max": None, "surface": "再热蒸汽", "equipment": "再热蒸汽管道", "limit": 551,
    },
}

POS_RE = re.compile(r"第\s*(\d+)\s*(?:排|屏)")
LIMIT_BASIS = "iplat_hourly 真实 DCS 历史超温报表（AFOL0203 2025-07～2026-11）核定报警定值"


def short_tag(raw_tag: str) -> str:
    t = str(raw_tag or "").strip()
    if t.startswith("ihdZG."):
        t = t[len("ihdZG."):]
    return t.upper()


def parse_cst_ms(text: str) -> int:
    dt = datetime.strptime(str(text).strip(), "%Y-%m-%d %H:%M:%S").replace(tzinfo=CST)
    return int(dt.timestamp() * 1000)


def stable_record_id(point_id: str, start_ms: int, end_ms: int) -> str:
    digest = hashlib.sha1(f"{point_id}|{start_ms}|{end_ms}".encode("utf-8")).hexdigest()[:16]
    return f"tr-{digest}"


def blank_region(sys_code: str, comp_code: str, pos_from: int, pos_to: int) -> dict:
    r = {k: None for k in REGION_KEYS}
    r["sys"] = sys_code
    r["comp"] = comp_code
    r["posFrom"] = pos_from
    r["posTo"] = pos_to
    return r


def compute_voronoi_ranges(positions: list[int], p_max: int) -> dict[int, tuple[int, int]]:
    """按相邻测点排/屏号中点划分无死角、无重叠的就近覆盖区间 [1, p_max]。"""
    ordered = sorted(set(positions))
    if not ordered:
        return {}
    mapping: dict[int, tuple[int, int]] = {}
    for idx, pos in enumerate(ordered):
        lo = 1 if idx == 0 else ((ordered[idx - 1] + pos) // 2 + 1)
        hi = p_max if idx == len(ordered) - 1 else ((pos + ordered[idx + 1]) // 2)
        mapping[pos] = (lo, hi)
    return mapping


def merge_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not intervals:
        return []
    ordered = sorted((a, b) for a, b in intervals if b > a)
    merged: list[tuple[int, int]] = []
    for a, b in ordered:
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    return merged


def band_durations_ms(event_items: list[dict], limit_c: float | None) -> list[int]:
    """按 overtemperature-core-v1.js bandSummary 相同口径（重叠归入最高档）计算 4 档毫秒数。"""
    if limit_c is None or not event_items:
        return [0, 0, 0, 0]
    edges = [5.0, 10.0, 20.0]
    marks: list[tuple[int, int, int]] = []
    for ev in event_items:
        excess = max(0.0, float(ev["peak"]) - float(limit_c))
        b_idx = 3
        for idx, edge in enumerate(edges):
            if excess < edge:
                b_idx = idx
                break
        marks.append((ev["start_ms"], b_idx, 1))
        marks.append((ev["end_ms"], b_idx, -1))
    marks.sort(key=lambda x: (x[0], x[1]))
    active = [0, 0, 0, 0]
    bands = [0, 0, 0, 0]
    cursor = None
    i = 0
    n = len(marks)
    while i < n:
        at = marks[i][0]
        if cursor is not None and at > cursor:
            for top in (3, 2, 1, 0):
                if active[top] > 0:
                    bands[top] += at - cursor
                    break
        while i < n and marks[i][0] == at:
            active[marks[i][1]] += marks[i][2]
            i += 1
        cursor = at
    return bands


def thermal_factor_preview(m_type: str, bands_ms: list[int], max_excess_c: float | None, direct: bool = True) -> float:
    """与前端 computeThermalCorrection 一致的热劣化修正系数预览（本排直测口径）。"""
    eta = 1.0 if m_type == "tube_wall" else (0.9 if m_type == "header_wall" else 0.0)
    if eta <= 0:
        return 1.0
    weights = [1.0, 1.8, 3.2, 5.5]
    h_eq = sum(w * (ms / 3600000.0) for w, ms in zip(weights, bands_ms))
    if h_eq <= 0:
        return 1.0
    kappa = 1.0 if direct else 0.85
    excess_term = 0.008 * max(0.0, float(max_excess_c or 0.0) - 5.0)
    delta = min(0.65, eta * kappa * (0.06 * math.log(1.0 + h_eq) + excess_term))
    return round(1.0 + delta, 4)


def load_monthly_afol00_totals(iplat_dir: Path) -> dict[str, int]:
    """读取 17 个月 AFOL00 月报各测点累计秒数，用于对账参考。"""
    totals: dict[str, int] = {}
    monthly_dir = iplat_dir / "data" / "overtemp" / "monthly"
    if not monthly_dir.exists():
        return totals
    for f in sorted(monthly_dir.glob("*.json")):
        payload = json.loads(f.read_text("utf-8"))
        for r in payload.get("rows", []):
            u = str(r.get("unit") or "").strip()
            if u not in ("1", "2"):
                continue
            key = f"{u}|{short_tag(r.get('tag', ''))}"
            totals[key] = totals.get(key, 0) + int(r.get("total_seconds") or 0)
    return totals


def supplement_report(payloads: dict, report: Path, monthly_dir: Path) -> dict:
    """按报表月逐点逐班对账，全部通过后仅追加缺失的真实区间。"""
    snapshot = json.loads(report.read_text('utf-8'))
    month = snapshot['month']
    if not re.fullmatch(r'\d{4}-(0[1-9]|1[0-2])', month):
        raise ValueError('无效的报表月份')
    official = json.loads((monthly_dir / f'{month}.json').read_text('utf-8'))
    if official['month'] != month or official.get('current_month'):
        raise ValueError('请使用同月的已结月报')
    expected = {(short_tag(row['tag']), shift): value['seconds']
                for row in official['rows'] if str(row['unit']) in payloads
                for shift, value in row['shifts'].items() if value['seconds']}
    existing = {}
    for payload in payloads.values():
        for row in payload['rows']:
            event = dict(zip(payload['columns'], row))
            existing[short_tag(event['tag']), event['start'], event['end']] = event

    first = datetime.strptime(month, '%Y-%m').replace(tzinfo=CST)
    next_month = (first + timedelta(days=32)).replace(day=1)
    start_min = int(first.timestamp() * 1000)
    start_max = int((next_month + timedelta(days=1)).timestamp() * 1000)
    totals = {}
    pending = {}
    seen = set()
    for row in snapshot['rows']:
        item = dict(zip(snapshot['columns'], row, strict=True))
        tag = short_tag(item['tag'])
        if not re.fullmatch(r'DCS[1-4]_[A-Z0-9_]+', tag):
            raise ValueError('无效的报表点位')
        unit = tag[3]
        if unit not in payloads:
            continue
        item['tag'] = tag
        start, end = item['start'], item['end']
        key = (tag, start, end)
        clock = datetime.strptime(item['total_duration'], '%H:%M:%S')
        seconds = clock.hour * 3600 + clock.minute * 60 + clock.second
        # 跨月记录按报表月份对账，保留原始起止时间。
        start_ms = parse_cst_ms(start)
        if (key in seen or item['type'] != '越高限' or seconds <= 0
                or not start_min <= start_ms < start_max
                or parse_cst_ms(end) - start_ms != seconds * 1000):
            raise ValueError(f'重复或无效区间：{tag} {start}')
        seen.add(key)
        for field in ('limit', 'peak', 'mean'):
            item[field] = float(item[field])
            if not math.isfinite(item[field]):
                raise ValueError(f'报表温度无效：{tag} {start}')
        if item['peak'] < item['limit']:
            raise ValueError(f'峰值低于限值：{tag} {start}')
        group = (tag, item['shift'])
        totals[group] = totals.get(group, 0) + seconds
        if key in existing:
            if any(existing[key][k] != item[k] for k in ('shift', 'limit', 'peak', 'mean', 'type')):
                raise ValueError(f'与上游事件冲突：{tag} {start}')
        else:
            pending[key] = item

    if not totals or totals != expected:
        raise ValueError('明细与 AFOL00 逐点逐班时长不符')
    for item in pending.values():
        payload = payloads[item['tag'][3]]
        payload['rows'].append([item.get(k) for k in payload['columns']])
    return {key: f'AFOL0203 补录 {month}' for key in pending}


def extract_all(iplat_dir: Path, report: Path | None = None) -> dict:
    groups_path = iplat_dir / "data" / "steam_water_wall_temp_groups.json"
    ev_u1_path = iplat_dir / "data" / "overtemp" / "events_u1.json"
    ev_u2_path = iplat_dir / "data" / "overtemp" / "events_u2.json"
    if not groups_path.exists():
        raise FileNotFoundError(f"未找到测点分组文件: {groups_path}")

    groups_data = json.loads(groups_path.read_text("utf-8"))
    ev_u1 = json.loads(ev_u1_path.read_text("utf-8"))
    ev_u2 = json.loads(ev_u2_path.read_text("utf-8"))
    sources = {}
    if report is not None:
        sources = supplement_report({'1': ev_u1, '2': ev_u2}, report, ev_u1_path.parent / 'monthly')
    afol00_totals = load_monthly_afol00_totals(iplat_dir)

    # 先扫描真实事件里的限值与描述，确保 100% 与报表实际定值一致
    observed_limits: dict[str, float] = {}
    observed_names: dict[str, str] = {}
    raw_events_by_unit: dict[str, list[dict]] = {"1": [], "2": []}
    all_months: set[str] = set()

    for unit, payload in (("1", ev_u1), ("2", ev_u2)):
        cols = payload["columns"]
        idx = {c: i for i, c in enumerate(cols)}
        for row in payload["rows"]:
            tag = short_tag(row[idx["tag"]])
            desc = str(row[idx["description"]] or "").strip()
            lim = row[idx["limit"]]
            peak = float(row[idx["peak"]])
            mean_val = float(row[idx["mean"]]) if row[idx["mean"]] is not None else None
            shift = str(row[idx["shift"]] or "").strip()
            over_type = str(row[idx["type"]] or "越高限").strip()
            start_str = str(row[idx["start"]]).strip()
            end_str = str(row[idx["end"]]).strip()
            dur_str = str(row[idx["total_duration"]] or "").strip()
            start_ms = parse_cst_ms(start_str)
            end_ms = parse_cst_ms(end_str)
            if end_ms <= start_ms:
                continue
            key = f"{unit}|{tag}"
            if isinstance(lim, (int, float)) and lim > 0:
                observed_limits[key] = float(lim)
            if desc:
                observed_names[key] = desc
            all_months.add(start_str[:7])
            raw_events_by_unit[unit].append({
                "unit": unit,
                "tag": tag,
                "description": desc,
                "shift": shift,
                "limit": float(lim) if isinstance(lim, (int, float)) else None,
                "peak": peak,
                "mean": mean_val,
                "over_type": over_type,
                "start_str": start_str,
                "end_str": end_str,
                "dur_str": dur_str,
                "start_ms": start_ms,
                "end_ms": end_ms,
            })

    points: list[dict] = []
    configs: list[dict] = []
    point_index_by_key: dict[str, int] = {}

    for unit, unit_key in (("1", "U1"), ("2", "U2")):
        unit_groups = groups_data["units"][unit_key]
        for grp in unit_groups:
            g_name = grp["group"]
            meta = GROUP_META[g_name]
            sys_code = meta["sys"]
            p_max = meta["p_max"]

            # 提取组内各测点直测排/屏号
            parsed_pos: dict[str, int] = {}
            if sys_code and sys_code != "DPGRQ" and p_max:
                for item in grp["tags"]:
                    tag = short_tag(item["tag"])
                    name = item["name"]
                    m = POS_RE.search(name)
                    if m:
                        pos_num = int(m.group(1))
                        if 1 <= pos_num <= p_max:
                            parsed_pos[tag] = pos_num
            voronoi = compute_voronoi_ranges(list(parsed_pos.values()), p_max) if parsed_pos and p_max else {}

            for item in grp["tags"]:
                tag = short_tag(item["tag"])
                key = f"{unit}|{tag}"
                name = item["name"] or observed_names.get(key) or tag
                point_id = f"tp-u{unit}-{tag.lower()}"
                config_id = f"tc-u{unit}-{tag.lower()}-v1"
                limit_c = observed_limits.get(key, meta["limit"])
                limit_basis = LIMIT_BASIS if limit_c is not None else ""

                direct_pos = parsed_pos.get(tag)
                regions: list[dict] = []
                mapping_confirmed = False
                mapping_basis = ""
                panel_label = ""
                cov_range = None

                if sys_code == "DPGRQ":
                    # 全大屏过热器 12 个出口壁温测点覆盖全大屏 L001~L006 区域
                    regions = [blank_region("DPGRQ", "GQ", 1, 6)]
                    mapping_confirmed = True
                    mapping_basis = "iplat_hourly 汽水系统壁温点表：全大屏过热器出口壁温区域共享覆盖 L001～L006"
                    panel_label = "全大屏区域 L001～L006"
                    cov_range = [1, 6]
                elif direct_pos is not None and direct_pos in voronoi:
                    lo, hi = voronoi[direct_pos]
                    regions = [blank_region(sys_code, comp, lo, hi) for comp in meta["comps"]]
                    mapping_confirmed = True
                    cov_range = [lo, hi]
                    unit_word = "屏" if "屏" in name else "排"
                    if lo == hi:
                        panel_label = f"L{direct_pos:03d}（第{direct_pos}{unit_word}直测）"
                        mapping_basis = f"DCS 点表定位（{name}）：直测 L{direct_pos:03d}"
                    else:
                        panel_label = f"直测 L{direct_pos:03d} · 就近 L{lo:03d}～L{hi:03d}"
                        mapping_basis = (
                            f"DCS 点表定位（{name}）：第{direct_pos}{unit_word}本排直测，"
                            f"按相邻测点中点就近覆盖 L{lo:03d}～L{hi:03d}"
                        )

                location = f"{unit}号机组 · {meta['equipment']}"
                if direct_pos is not None:
                    location += f" · 左数第{direct_pos}{'屏' if '屏' in name else '排'}"

                pt_obj = {
                    "id": point_id,
                    "unit": unit,
                    "tag": tag,
                    "name": name,
                    "group": g_name,
                    "system": sys_code,
                    "measurementType": meta["type"],
                    "location": location,
                    "panel": panel_label,
                    "directPos": direct_pos,
                    "coverageRange": cov_range,
                    "commissionedAt": None,
                    "active": True,
                    "revision": 1,
                    "createdAt": SEED_TIMESTAMP_MS,
                    "updatedAt": SEED_TIMESTAMP_MS,
                    "createdBy": "iplat-sync",
                    "updatedBy": "iplat-sync",
                }
                cfg_obj = {
                    "id": config_id,
                    "pointId": point_id,
                    "revision": 1,
                    "effectiveFrom": BASELINE_EFFECTIVE_MS,
                    "limitC": limit_c,
                    "limitBasis": limit_basis,
                    "mappingConfirmed": mapping_confirmed,
                    "mappingBasis": mapping_basis,
                    "directPos": direct_pos,
                    "regions": regions,
                    "createdAt": SEED_TIMESTAMP_MS,
                    "createdBy": "iplat-sync",
                }
                point_index_by_key[key] = len(points)
                points.append(pt_obj)
                configs.append(cfg_obj)

    # 若事件中出现不在分组表内的点（兜底保护，实际应为 0）
    for unit in ("1", "2"):
        for ev in raw_events_by_unit[unit]:
            key = f"{unit}|{ev['tag']}"
            if key in point_index_by_key:
                continue
            point_id = f"tp-u{unit}-{ev['tag'].lower()}"
            config_id = f"tc-u{unit}-{ev['tag'].lower()}-v1"
            pt_obj = {
                "id": point_id,
                "unit": unit,
                "tag": ev["tag"],
                "name": ev["description"] or ev["tag"],
                "group": "其他超温报表测点",
                "system": "",
                "measurementType": "other",
                "location": f"{unit}号机组",
                "panel": "",
                "directPos": None,
                "coverageRange": None,
                "commissionedAt": None,
                "active": True,
                "revision": 1,
                "createdAt": SEED_TIMESTAMP_MS,
                "updatedAt": SEED_TIMESTAMP_MS,
                "createdBy": "iplat-sync",
                "updatedBy": "iplat-sync",
            }
            cfg_obj = {
                "id": config_id,
                "pointId": point_id,
                "revision": 1,
                "effectiveFrom": BASELINE_EFFECTIVE_MS,
                "limitC": ev["limit"],
                "limitBasis": LIMIT_BASIS if ev["limit"] else "",
                "mappingConfirmed": False,
                "mappingBasis": "",
                "directPos": None,
                "regions": [],
                "createdAt": SEED_TIMESTAMP_MS,
                "createdBy": "iplat-sync",
            }
            point_index_by_key[key] = len(points)
            points.append(pt_obj)
            configs.append(cfg_obj)

    # 构建去重后的标准超温区间记录
    records: list[dict] = []
    compact_records: list[list] = []
    seen_rec_ids: set[str] = set()
    events_by_point_idx: dict[int, list[dict]] = {}
    shifts = ["", "甲班", "乙班", "丙班", "丁班"]
    shift_to_idx = {s: i for i, s in enumerate(shifts)}

    for unit in ("1", "2"):
        for ev in sorted(raw_events_by_unit[unit], key=lambda x: (x["start_ms"], x["end_ms"], x["tag"])):
            key = f"{unit}|{ev['tag']}"
            p_idx = point_index_by_key[key]
            pt = points[p_idx]
            cfg = configs[p_idx]
            if cfg["limitC"] is not None and ev["peak"] < cfg["limitC"]:
                continue
            rec_id = stable_record_id(pt["id"], ev["start_ms"], ev["end_ms"])
            if rec_id in seen_rec_ids:
                continue
            seen_rec_ids.add(rec_id)
            source = sources.get((ev['tag'], ev['start_str'], ev['end_str']))
            note_parts = [f"{source or 'iplat_hourly AFOL0203'}｜{ev['over_type']}"]
            if ev["shift"]:
                note_parts.append(f"班组：{ev['shift']}")
            if ev["mean"] is not None:
                note_parts.append(f"均值：{ev['mean']}℃")
            if ev["limit"] is not None:
                note_parts.append(f"报表限值：{ev['limit']}℃")
            note = "｜".join(note_parts)
            rec = {
                "id": rec_id,
                "pointId": pt["id"],
                "configId": cfg["id"],
                "kind": "interval",
                "startAt": ev["start_ms"],
                "endAt": ev["end_ms"],
                "temperatureC": ev["peak"],
                "verified": True,
                "note": note,
                "status": "active",
                "revision": 1,
                "createdAt": SEED_TIMESTAMP_MS,
                "updatedAt": SEED_TIMESTAMP_MS,
                "createdBy": "iplat-sync",
                "updatedBy": "iplat-sync",
            }
            records.append(rec)
            events_by_point_idx.setdefault(p_idx, []).append(ev)
            s_idx = shift_to_idx.get(ev["shift"], 0)
            compact_records.append([
                p_idx,
                ev["start_ms"] // 1000,
                ev["end_ms"] // 1000,
                round(ev["peak"], 2),
                round(ev["mean"], 2) if ev["mean"] is not None else None,
                s_idx,
                rec_id,
                *([source] if source else []),
            ])

    months_sorted = sorted(all_months)
    meta_info = {
        "source": "iplat_hourly",
        "monthRange": f"{months_sorted[0]}～{months_sorted[-1]}" if months_sorted else "",
        "months": months_sorted,
        "capturedDate": ev_u1.get("captured_date") or "2026-12-05",
        "pointCount": len(points),
        "mappedPointCount": sum(1 for c in configs if c["mappingConfirmed"]),
        "recordCount": len(records),
        "activeOvertempPointCount": len(events_by_point_idx),
        "generatedAt": SEED_TIMESTAMP_MS,
    }
    return {
        "meta": meta_info,
        "points": points,
        "configs": configs,
        "records": records,
        "compact_records": compact_records,
        "events_by_point_idx": events_by_point_idx,
        "raw_events": raw_events_by_unit["1"] + raw_events_by_unit["2"],
        "afol00_totals": afol00_totals,
    }


def write_seed_js(bundle: dict) -> None:
    """生成紧凑的前后端共用预置基线模块 assets/app/overtemperature-iplat-seed-v1.js。"""
    compact_points = []
    for pt, cfg in zip(bundle["points"], bundle["configs"]):
        compact_points.append([
            pt["id"],
            pt["unit"],
            pt["tag"],
            pt["name"],
            pt["group"],
            pt["system"],
            pt["measurementType"],
            pt["location"],
            pt["panel"],
            pt["directPos"],
            pt["coverageRange"],
            cfg["id"],
            cfg["limitC"],
            cfg["limitBasis"],
            cfg["mappingConfirmed"],
            cfg["mappingBasis"],
            [[r["sys"], r["comp"], r["posFrom"], r["posTo"]] for r in cfg["regions"]],
        ])

    payload = {
        "meta": bundle["meta"],
        "effectiveFrom": BASELINE_EFFECTIVE_MS,
        "seedAt": SEED_TIMESTAMP_MS,
        "points": compact_points,
        "records": bundle["compact_records"],
    }
    json_str = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    js_code = f"""/* 自动生成自 D:/本地数据/iplat_hourly（scripts/sync_iplat_overtemperature.py）。
 * 包含 1#/2# 机组完整汽水壁温与汽温测点台账、就近排屏映射及 2025-07～2026-11 超温区间基线。
 * 请勿手工编辑紧凑载荷；更新数据请重新运行同步脚本。 */
(function (root) {{
  'use strict';
  var RAW = {json_str};
  var SHIFTS = ['', '甲班', '乙班', '丙班', '丁班'];
  var REGION_KEYS = ['sys','comp','wall','spaces','posFrom','posTo','pos2From','pos2To','tubeFrom','tubeTo','dirs','parts','corners','layers','nozzles'];
  var cache = null;

  function makeRegion(tuple) {{
    var r = {{}};
    for (var i = 0; i < REGION_KEYS.length; i += 1) r[REGION_KEYS[i]] = null;
    r.sys = tuple[0];
    r.comp = tuple[1];
    r.posFrom = tuple[2];
    r.posTo = tuple[3];
    return r;
  }}

  function materialize() {{
    if (cache) return cache;
    var points = [], configs = [], records = [];
    var seedAt = RAW.seedAt, eff = RAW.effectiveFrom;
    for (var i = 0; i < RAW.points.length; i += 1) {{
      var p = RAW.points[i];
      points.push({{
        id: p[0], unit: p[1], tag: p[2], name: p[3], group: p[4], system: p[5],
        measurementType: p[6], location: p[7], panel: p[8], directPos: p[9],
        coverageRange: p[10], commissionedAt: null, active: true, revision: 1,
        createdAt: seedAt, updatedAt: seedAt, createdBy: 'iplat-sync', updatedBy: 'iplat-sync'
      }});
      configs.push({{
        id: p[11], pointId: p[0], revision: 1, effectiveFrom: eff,
        limitC: p[12], limitBasis: p[13], mappingConfirmed: p[14], mappingBasis: p[15],
        directPos: p[9], regions: (p[16] || []).map(makeRegion),
        createdAt: seedAt, createdBy: 'iplat-sync'
      }});
    }}
    for (var j = 0; j < RAW.records.length; j += 1) {{
      var r = RAW.records[j];
      var pt = points[r[0]], cfg = configs[r[0]];
      var shift = SHIFTS[r[5]] || '';
      var note = (r[7] || 'iplat_hourly AFOL0203') + '｜越高限' +
        (shift ? '｜班组：' + shift : '') +
        (r[4] !== null ? '｜均值：' + r[4] + '℃' : '') +
        (cfg.limitC !== null ? '｜报表限值：' + cfg.limitC + '℃' : '');
      records.push({{
        id: r[6], pointId: pt.id, configId: cfg.id, kind: 'interval',
        startAt: r[1] * 1000, endAt: r[2] * 1000, temperatureC: r[3],
        verified: true, note: note, status: 'active', revision: 1,
        createdAt: seedAt, updatedAt: seedAt, createdBy: 'iplat-sync', updatedBy: 'iplat-sync'
      }});
    }}
    cache = {{ meta: RAW.meta, points: points, configs: configs, records: records }};
    return cache;
  }}

  var api = {{
    meta: RAW.meta,
    getSnapshot: materialize
  }};
  root.BTOvertemperatureSeed = api;
  if (typeof globalThis !== 'undefined') globalThis.BTOvertemperatureSeed = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}})(typeof window !== 'undefined' ? window : globalThis);
"""
    OUT_SEED_JS.parent.mkdir(parents=True, exist_ok=True)
    OUT_SEED_JS.write_text(js_code, encoding="utf-8")


def write_csv_and_xlsx(bundle: dict) -> None:
    OUT_DATA_DIR.mkdir(parents=True, exist_ok=True)
    points = bundle["points"]
    configs = bundle["configs"]
    events_by_idx = bundle["events_by_point_idx"]
    afol00_totals = bundle["afol00_totals"]

    # 1. 基础温度测点台账 CSV & XLSX
    ledger_headers = [
        "序号", "机组", "测点分组", "DCS Tag", "测点名称", "测量类型", "测量类型代码",
        "系统码", "受热面/设备", "安装位置", "管屏", "温度限值(℃)", "限值依据", "启用状态", "备注",
    ]
    ledger_rows = []
    for idx, (pt, cfg) in enumerate(zip(points, configs), 1):
        g_meta = GROUP_META.get(pt["group"], {"type_label": "其他测量", "surface": pt["group"]})
        ledger_rows.append([
            idx,
            f"{pt['unit']}号机组",
            pt["group"],
            pt["tag"],
            pt["name"],
            g_meta["type_label"],
            pt["measurementType"],
            pt["system"],
            g_meta["surface"],
            pt["location"],
            pt["panel"],
            cfg["limitC"] if cfg["limitC"] is not None else "",
            cfg["limitBasis"],
            "启用",
            cfg["mappingBasis"],
        ])

    ledger_csv = OUT_DATA_DIR / "基础温度测点台账.csv"
    with ledger_csv.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(ledger_headers)
        w.writerows(ledger_rows)

    try:
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Font, PatternFill
        from openpyxl.utils import get_column_letter

        wb = Workbook()
        ws = wb.active
        ws.title = "测点台账"
        ws.append(ledger_headers)
        header_fill = PatternFill("solid", fgColor="1E3A5F")
        header_font = Font(name="Microsoft YaHei", bold=True, color="FFFFFF", size=10)
        body_font = Font(name="Microsoft YaHei", size=10)
        for col_i in range(1, len(ledger_headers) + 1):
            cell = ws.cell(row=1, column=col_i)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
        for r in ledger_rows:
            ws.append(r)
        for row_cells in ws.iter_rows(min_row=2, max_row=len(ledger_rows) + 1):
            for cell in row_cells:
                cell.font = body_font
        widths = [6, 9, 26, 20, 42, 11, 14, 9, 16, 28, 28, 12, 36, 9, 44]
        for col_i, width in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(col_i)].width = width
        ws.freeze_panes = "A2"
        wb.save(OUT_DATA_DIR / "基础温度测点台账.xlsx")
    except ImportError:
        pass

    # 2. 各测点累计超温汇总 CSV（按累计超温时长降序）
    summary_headers = [
        "机组", "DCS Tag", "测点名称", "测点分组", "系统码", "覆盖管排/屏",
        "温度限值(℃)", "超温次数(归并段)", "原始事件条数", "累计超温总秒数(并集)",
        "累计超温总小时(h)", "AFOL00月报总秒数(参考)", "最长单次秒数",
        "最高峰值(℃)", "最大超限(℃)",
        "0～<5℃秒数", "5～<10℃秒数", "10～<20℃秒数", "≥20℃秒数",
        "直测排寿命修正系数(×α)", "邻近排寿命修正系数(×α)",
    ]
    summary_rows = []
    for idx, (pt, cfg) in enumerate(zip(points, configs)):
        evs = events_by_idx.get(idx, [])
        merged = merge_intervals([(e["start_ms"], e["end_ms"]) for e in evs])
        dur_ms = sum(b - a for a, b in merged)
        longest_ms = max((b - a for a, b in merged), default=0)
        peak_c = max((e["peak"] for e in evs), default=None)
        lim = cfg["limitC"]
        max_excess = round(max(0.0, peak_c - lim), 2) if (peak_c is not None and lim is not None) else None
        bands_ms = band_durations_ms(evs, lim)
        f_direct = thermal_factor_preview(pt["measurementType"], bands_ms, max_excess, direct=True)
        f_near = thermal_factor_preview(pt["measurementType"], bands_ms, max_excess, direct=False)
        afol_sec = afol00_totals.get(f"{pt['unit']}|{pt['tag']}", 0)
        summary_rows.append({
            "dur_ms": dur_ms,
            "count": len(evs),
            "tag": pt["tag"],
            "cols": [
                f"{pt['unit']}号机组",
                pt["tag"],
                pt["name"],
                pt["group"],
                pt["system"],
                pt["panel"],
                lim if lim is not None else "",
                len(merged),
                len(evs),
                round(dur_ms / 1000),
                round(dur_ms / 3600000.0, 4),
                afol_sec,
                round(longest_ms / 1000),
                round(peak_c, 2) if peak_c is not None else "",
                max_excess if max_excess is not None else "",
                round(bands_ms[0] / 1000),
                round(bands_ms[1] / 1000),
                round(bands_ms[2] / 1000),
                round(bands_ms[3] / 1000),
                f"{f_direct:.3f}",
                f"{f_near:.3f}",
            ],
        })
    summary_rows.sort(key=lambda x: (-x["dur_ms"], -x["count"], x["tag"]))
    summary_csv = OUT_DATA_DIR / "各测点累计超温汇总_2025-07_2026-11.csv"
    with summary_csv.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(summary_headers)
        for item in summary_rows:
            w.writerow(item["cols"])

    # 3. 1#/2# 机组全量超温事件明细 CSV（可直接兼容月报导入器）
    events_csv = OUT_DATA_DIR / "超温事件明细_2025-07_2026-11.csv"
    ev_headers = ["机组", "点位", "描述", "班组", "限值(℃)", "最值", "均值", "越限类型", "开始时间", "结束时间", "总时长(秒)"]
    with events_csv.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(ev_headers)
        for ev in sorted(bundle["raw_events"], key=lambda x: (x["start_ms"], x["unit"], x["tag"])):
            w.writerow([
                f"{ev['unit']}号机组",
                ev["tag"],
                ev["description"],
                ev["shift"],
                ev["limit"] if ev["limit"] is not None else "",
                ev["peak"],
                ev["mean"] if ev["mean"] is not None else "",
                ev["over_type"],
                ev["start_str"],
                ev["end_str"],
                ev["dur_str"],
            ])


def main() -> None:
    parser = argparse.ArgumentParser(description="同步 iplat_hourly 超温数据至本系统")
    parser.add_argument("--source", type=Path, default=DEFAULT_IPLAT_DIR, help="iplat_hourly 根目录路径")
    parser.add_argument('--report', type=Path, help='可选的本地 AFOL0203 月报 JSON，按 AFOL00 核对后补缺')
    args = parser.parse_args()

    bundle = extract_all(args.source, args.report)
    write_seed_js(bundle)
    write_csv_and_xlsx(bundle)
    m = bundle["meta"]
    print(
        f"OK: synced {m['pointCount']} points ({m['mappedPointCount']} mapped), "
        f"{m['recordCount']} unique events across {m['activeOvertempPointCount']} active points "
        f"({m['monthRange']})"
    )
    print(f"Seed JS: {OUT_SEED_JS} ({OUT_SEED_JS.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
