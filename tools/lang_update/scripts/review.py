#!/usr/bin/env python3
"""Human review interface: pending list, batch accept, summary, status.

Every new key starts as ``pending``; the ``queue`` column is only an attention
hint (A = flagged, B = unflagged), never a permission to skip review.

    python scripts/review.py build runs/26.4-rc-1   # internal: candidates -> review.csv
    python scripts/review.py summary [--check]
    python scripts/review.py list --pending-only
    python scripts/review.py set --key ... --value ...
    python scripts/review.py reject --key ... --feedback ...
    python scripts/review.py rework --key ... --feedback ...
    python scripts/review.py accept --family block
    python scripts/review.py unaccept --family block --since 2026-12-04T15:00:00+08:00
    python scripts/review.py status
    python scripts/review.py related --key <key> [--old 旧] [--new 新] [--json]
    python scripts/review.py sheet [--out sheet.html] [--open]
    python scripts/review.py decide --file decisions.json [--dry-run]

If ``--run`` is omitted the most recently updated ``runs/*`` directory is used.
``review.py`` never writes ``decisions.json`` and never decides a pending row
on the user's behalf.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import webbrowser
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

from common import (
    BLOCK_TERM_RULES,
    BULK_MIN_CONFIDENCE,
    BULK_MIN_EVIDENCE,
    FORMAT_FLAGS,
    REVIEW_COLUMNS,
    REVIEW_DECISIONS,
    REVIEW_QUEUES,
    RISK_FLAGS,
    SCHEMA,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    family_of,
    load_main,
    load_progress,
    mark_stage,
    now_iso,
    parse_flags,
    pretty_relative,
    read_candidates,
    read_json,
    read_jsonl,
    read_review,
    require_run_dir,
    run_dir_for,
    save_progress,
    stage_three_lines,
    version_from_run_dir,
    write_json_atomic,
    write_review_if_changed,
    write_text_atomic,
)
from related import build_corpus, related_for
# ---------------------------------------------------------------------------
# Run selection and shared loaders
# ---------------------------------------------------------------------------

def latest_run_dir() -> Path | None:
    if not run_dir_for("dummy").parent.exists():
        return None
    best: tuple[float, Path] | None = None
    for child in run_dir_for("dummy").parent.iterdir():
        if not child.is_dir():
            continue
        marker = child / "progress.json"
        if not marker.exists() and not (child / "review.csv").exists():
            continue
        stamp = marker.stat().st_mtime if marker.exists() else child.stat().st_mtime
        if best is None or stamp > best[0]:
            best = (stamp, child)
    return best[1] if best else None


def select_run(value: str | None) -> Path:
    if value:
        return require_run_dir(value)
    latest = latest_run_dir()
    if latest is None:
        raise CliError(
            "还没有任何运行目录",
            ExitCode.PENDING_REVIEW,
            code="RUN_NOT_FOUND",
            next_command="python scripts/run.py <version>",
        )
    return latest


def load_candidates_map(run_dir: Path) -> dict[str, dict[str, Any]]:
    records = read_candidates(run_dir / "candidates.jsonl")
    return {str(r["key"]): r for r in records if r.get("key")}


def load_validation_map(run_dir: Path) -> dict[str, list[dict[str, Any]]]:
    report = read_json(run_dir / "validation.json", default=None)
    if not isinstance(report, dict):
        return {}
    result: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for finding in report.get("findings", []):
        result[str(finding.get("key") or "")].append(finding)
    return result


def validation_summary(run_dir: Path) -> dict[str, int]:
    report = read_json(run_dir / "validation.json", default=None)
    summary = (report or {}).get("summary") if isinstance(report, dict) else None
    if isinstance(summary, dict):
        return {
            "errors": int(summary.get("errors") or 0),
            "warnings": int(summary.get("warnings") or 0),
            "infos": int(summary.get("infos") or 0),
        }
    return {"errors": 0, "warnings": 0, "infos": 0}


def row_flags(row: dict[str, str]) -> set[str]:
    return set(parse_flags(row.get("flags")))


def row_confidence(row: dict[str, str]) -> float:
    try:
        return float(row.get("confidence") or 0)
    except ValueError:
        return 0.0


def has_blocking_finding(
    key: str, validation: dict[str, list[dict[str, Any]]]
) -> bool:
    return any(
        str(item.get("severity")) in {"ERROR", "WARN"}
        for item in validation.get(key, [])
    )


# ---------------------------------------------------------------------------
# Queue rules
# ---------------------------------------------------------------------------

def a_queue_reason(
    row: dict[str, str], findings: list[dict[str, Any]]
) -> str:
    """Why a pending queue=A row still needs a human (single source of truth)."""
    status = row.get("status") or ""
    if status == "REVIEW":
        return "REVIEW"
    if status == "SKIP":
        return "SKIP"
    flags = row_flags(row)
    if flags & RISK_FLAGS:
        return "风险 flag"
    if flags & FORMAT_FLAGS:
        return "格式 flag"
    if findings:
        return "校验 " + str(findings[0].get("code"))
    if row_confidence(row) < BULK_MIN_CONFIDENCE:
        return "自评低"
    return "证据不足"


def queue_for(
    candidate: dict[str, Any],
    validation: dict[str, list[dict[str, Any]]],
) -> str:
    status = str(candidate.get("status") or "").upper()
    flags = set(parse_flags(candidate.get("flags")))
    key = str(candidate.get("key") or "")
    if status in {"REVIEW", "SKIP"}:
        return "A"
    if flags & (RISK_FLAGS | FORMAT_FLAGS):
        return "A"
    if has_blocking_finding(key, validation):
        return "A"
    if status == "MODIFY":
        try:
            confidence = float(candidate.get("confidence") or 0)
        except (TypeError, ValueError):
            confidence = 0.0
        evidence = [e for e in candidate.get("evidence_keys", []) if e]
        if confidence < BULK_MIN_CONFIDENCE or len(evidence) < BULK_MIN_EVIDENCE:
            return "A"
        return "B"
    if status == "KEEP":
        return "B"
    return "A"


def bulk_ineligible_reasons(
    row: dict[str, str],
    candidate: dict[str, Any] | None,
    validation: dict[str, list[dict[str, Any]]],
) -> list[str]:
    """Return the reasons a row must not be touched by ``accept --family``."""

    reasons: list[str] = []
    status = (row.get("status") or "").upper()
    flags = row_flags(row)
    key = row.get("key") or ""

    if (row.get("decision") or "") not in {"pending", "accepted"}:
        reasons.append(f"decision={row.get('decision')}（已裁决）")
    if (
        (row.get("decision") or "") == "accepted"
        and (row.get("reviewer") or "")
        and not (row.get("reviewer") or "").startswith("bulk:")
    ):
        reasons.append(f"reviewer={row.get('reviewer')}（人工已裁决，批量不覆盖）")
    if status not in {"KEEP", "MODIFY"}:
        reasons.append(f"status={status}（只接受 KEEP/MODIFY）")
    if flags & RISK_FLAGS:
        reasons.append("带风险 flag：" + ",".join(sorted(flags & RISK_FLAGS)))
    if flags & FORMAT_FLAGS:
        reasons.append("带格式 flag：" + ",".join(sorted(flags & FORMAT_FLAGS)))
    if (row.get("sfc_value") or "").strip():
        reasons.append("有 sfc_value 覆盖")
    if (row.get("sfw_value") or "").strip():
        reasons.append("有 sfw_value 覆盖")
    if (row.get("term_revision_id") or "").strip():
        reasons.append("属于术语修订（term_revision_id）")
    if has_blocking_finding(key, validation) and not (row.get("notes") or "").strip():
        reasons.append("有未解释的校验 WARN/ERROR")

    if status == "MODIFY":
        # ``confidence`` is a self-reported hint, not a gate: bulk acceptance
        # is blocked by concrete evidence/flags, never by the model's vibes.
        evidence = (
            [e for e in (candidate or {}).get("evidence_keys", []) if e]
            if candidate
            else []
        )
        if len(evidence) < BULK_MIN_EVIDENCE:
            reasons.append(f"证据键 {len(evidence)} < {BULK_MIN_EVIDENCE}")

    return reasons


# ---------------------------------------------------------------------------
# Build review.csv
# ---------------------------------------------------------------------------

def build_review_rows(
    run_dir: Path,
    *,
    reset: bool = False,
) -> tuple[list[dict[str, str]], dict[str, str]]:
    diff = read_json(run_dir / "diff.json", default=None)
    if not isinstance(diff, dict):
        raise CliError(
            f"缺少 diff.json：{run_dir}",
            ExitCode.ERROR,
            code="RUN_NOT_FOUND",
            next_command=f"python scripts/diff.py runs/{run_dir.name}",
        )
    candidates = load_candidates_map(run_dir)
    validation = load_validation_map(run_dir)
    rows_by_key: dict[str, dict[str, str]] = {}
    if not reset and (run_dir / "review.csv").exists():
        for row in read_review(run_dir / "review.csv"):
            rows_by_key[row["key"]] = row

    new_rows: list[dict[str, str]] = []
    timestamp = now_iso()
    for entry in diff.get("new", []):
        key = str(entry["key"])
        candidate = candidates.get(key) or {}
        status = str(candidate.get("status") or "REVIEW").upper()
        family = str(entry.get("family") or family_of(key))
        zh_cn = str(entry.get("zh_cn") or "")
        proposed = ""
        if status == "KEEP":
            proposed = str(candidate.get("zh_meme") or zh_cn)
        elif status == "MODIFY":
            proposed = str(candidate.get("zh_meme") or "")
        confidence = candidate.get("confidence")
        confidence_text = (
            f"{float(confidence):.2f}" if isinstance(confidence, (int, float)) else ""
        )
        flags_text = ",".join(str(f) for f in candidate.get("flags", []) if f)

        queue = queue_for(candidate, validation) if candidate else "A"
        decision = "pending"
        reviewer = ""
        notes = ""

        new_rows.append(
            {
                "key": key,
                "family": family,
                "en_us": str(entry.get("en_us") or ""),
                "zh_cn": zh_cn,
                "proposed": proposed,
                "status": status,
                "queue": queue,
                "decision": decision,
                "final_zh_meme": "",
                "sfc_value": "",
                "sfw_value": "",
                "confidence": confidence_text,
                "flags": flags_text,
                "feedback": "",
                "term_revision_id": "",
                "reviewer": reviewer,
                "notes": notes,
            }
        )

    rows: list[dict[str, str]] = []
    for row in new_rows:
        existing = rows_by_key.get(row["key"])
        if existing is None:
            rows.append(row)
            continue
        merged = dict(existing)
        # Stable columns always refreshed.
        merged["family"] = row["family"]
        merged["en_us"] = row["en_us"]
        merged["zh_cn"] = row["zh_cn"]
        # Pending rows follow the latest candidates/validation; decided rows
        # are never silently rewritten.
        if (existing.get("decision") or "pending") == "pending":
            merged["proposed"] = row["proposed"]
            merged["status"] = row["status"]
            merged["confidence"] = row["confidence"]
            merged["flags"] = row["flags"]
            merged["queue"] = row["queue"]
        rows.append(merged)

    for row in rows:
        if (row.get("queue") or "") not in REVIEW_QUEUES:
            row["queue"] = "A"
        if (row.get("decision") or "") not in REVIEW_DECISIONS:
            row["decision"] = "pending"
    return rows, {row["key"]: row["family"] for row in rows}


def cmd_build(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows, _ = build_review_rows(run_dir, reset=args.reset)
    changed = write_review_if_changed(rows, run_dir / "review.csv")
    target = version_from_run_dir(run_dir)
    progress = load_progress(run_dir, target)
    mark_stage(
        run_dir,
        progress,
        "review",
        "done",
        rows=len(rows),
        changed=changed,
    )
    save_progress(run_dir, progress)
    summary = compute_summary(run_dir, rows)
    write_summary(run_dir, summary)
    stage_three_lines(
        f"生成评审表 {target} → {pretty_relative(run_dir / 'review.csv')}",
        (
            f"共 {summary['totals']['total']} / pending {summary['totals']['pending']} / "
            f"建议先看 {summary['totals']['queues']['A']} / 其余 "
            f"{summary['totals']['queues']['B'] + summary['totals']['queues']['C']}"
        ),
        "python scripts/review.py summary",
    )
    return ExitCode.OK


# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

def _family_term_hits(
    run_dir: Path, rows: list[dict[str, str]]
) -> dict[str, dict[str, int]]:
    records = read_jsonl(run_dir / "neighbors.jsonl")
    lexicons: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for record in records:
        family = str(record.get("family") or family_of(str(record.get("key") or "")))
        for item in record.get("lexicon", []) or []:
            lexicons[family].append(item)
    counts: dict[str, Counter[str]] = defaultdict(Counter)
    for row in rows:
        family = row.get("family") or family_of(row.get("key") or "")
        value = row.get("final_zh_meme") or row.get("proposed") or ""
        if not value:
            continue
        for term in set(BLOCK_TERM_RULES.values()):
            if term in value:
                counts[family][term] += value.count(term)
        for item in lexicons.get(family, []):
            term = str(item.get("zh_meme") or "")
            if term and term in value:
                counts[family][term] += value.count(term)
    return {family: dict(counter) for family, counter in counts.items()}


def compute_summary(run_dir: Path, rows: list[dict[str, str]]) -> dict[str, Any]:
    validation = load_validation_map(run_dir)
    report = read_json(run_dir / "validation.json", default=None) or {}
    vsummary = validation_summary(run_dir)
    term_hits = _family_term_hits(run_dir, rows)

    families: dict[str, dict[str, Any]] = {}
    totals = {
        "total": len(rows),
        "pending": 0,
        "rework": 0,
        "accepted": 0,
        "edited": 0,
        "rejected": 0,
        "queues": {"A": 0, "B": 0, "C": 0},
        "status": Counter(),
        "errors": 0,
        "warnings": 0,
        "infos": 0,
    }
    for row in rows:
        family = row.get("family") or family_of(row.get("key") or "")
        bucket = families.setdefault(
            family,
            {
                "total": 0,
                "pending": 0,
                "rework": 0,
                "accepted": 0,
                "edited": 0,
                "rejected": 0,
                "queues": {"A": 0, "B": 0, "C": 0},
                "status": Counter(),
                "errors": 0,
                "warnings": 0,
                "infos": 0,
                "a_keys": [],
                "a_total": 0,
                "a_reasons": Counter(),
                "terms": term_hits.get(family, {}),
            },
        )
        bucket["total"] += 1
        decision = row.get("decision") or "pending"
        if decision == "pending":
            bucket["pending"] += 1
            totals["pending"] += 1
        elif decision == "rework":
            bucket["rework"] += 1
            totals["rework"] += 1
        elif decision == "accepted":
            bucket["accepted"] += 1
            totals["accepted"] += 1
        elif decision == "edited":
            bucket["edited"] += 1
            totals["edited"] += 1
        elif decision == "rejected":
            bucket["rejected"] += 1
            totals["rejected"] += 1

        queue = row.get("queue") or "A"
        if queue in bucket["queues"]:
            bucket["queues"][queue] += 1
            totals["queues"][queue] += 1
        status = row.get("status") or ""
        bucket["status"][status] += 1
        totals["status"][status] += 1

        key = row.get("key") or ""
        findings = validation.get(key, [])
        for finding in findings:
            severity = str(finding.get("severity") or "")
            if severity == "ERROR":
                bucket["errors"] += 1
                totals["errors"] += 1
            elif severity == "WARN":
                bucket["warnings"] += 1
                totals["warnings"] += 1
            elif severity == "INFO":
                bucket["infos"] += 1
                totals["infos"] += 1

        if queue == "A" and decision == "pending":
            bucket["a_total"] += 1
            bucket["a_keys"].append(key)
            bucket["a_reasons"][a_queue_reason(row, findings)] += 1

    for bucket in families.values():
        bucket["status"] = dict(bucket["status"])
        bucket["a_reasons"] = dict(bucket["a_reasons"])
        bucket["a_keys"] = sorted(bucket["a_keys"])[:8]
    totals["status"] = dict(totals["status"])
    return {
        "schema": SCHEMA,
        "target": version_from_run_dir(run_dir),
        "generated_at": now_iso(),
        "validation": vsummary,
        "source": {
            "review_csv": pretty_relative(run_dir / "review.csv"),
            "validation_json": pretty_relative(run_dir / "validation.json"),
            "candidates": len(read_candidates(run_dir / "candidates.jsonl")),
            "validation_mode": report.get("mode"),
        },
        "totals": totals,
        "families": families,
    }


def _summary_body(summary: dict[str, Any]) -> str:
    totals = summary["totals"]
    lines = [
        f"# {summary['target']} 评审摘要",
        "",
        f"> 生成于 {summary['generated_at']}；"
        f"来源 `{summary['source']['review_csv']}` / "
        f"`{summary['source']['validation_json']}`。",
        "",
        "## 总览",
        "",
        f"- 条目 {totals['total']}；pending {totals['pending']}；rework {totals['rework']}；"
        f"accepted {totals['accepted']}；edited {totals['edited']}；rejected {totals['rejected']}",
        f"- 建议先看 {totals['queues']['A']} 条 / 其余 "
        f"{totals['queues']['B'] + totals['queues']['C']} 条",
        f"- 校验 ERROR {summary['validation']['errors']} / "
        f"WARN {summary['validation']['warnings']} / INFO {summary['validation']['infos']}",
    ]
    ranked = sorted(
        summary["families"].items(),
        key=lambda item: (-(item[1]["queues"]["A"] + item[1]["pending"]), item[0]),
    )
    if ranked:
        lines.append("- 先看：" + "、".join(
            f"{family}（提示 {bucket['queues']['A']}）" if bucket["queues"]["A"]
            else f"{family}（pending {bucket['pending']}）"
            for family, bucket in ranked[:6]
        ))
    lines.append("")

    for family, bucket in sorted(summary["families"].items()):
        lines.append(
            f"## {family}（建议先看 {bucket['queues']['A']} / 其余 "
            f"{bucket['queues']['B'] + bucket['queues']['C']}；pending {bucket['pending']}）"
        )
        lines.append("")
        a_keys = bucket.get("a_keys") or []
        reasons = bucket.get("a_reasons") or {}
        if bucket.get("a_total"):
            reason_text = "；".join(
                f"{reason} ×{count}" for reason, count in sorted(reasons.items())
            )
            lines.append(
                f"- 建议先看：{bucket.get('a_total', 0)} 条"
                f"（示例：{', '.join(a_keys[:5])}；{reason_text}）"
            )
        else:
            lines.append("- 建议先看：0 条")
        lines.append(
            f"- 未触发提示：{bucket['queues']['B'] + bucket['queues']['C']} 条"
            + (
                "（证据："
                + ", ".join(
                    f"{term} ×{count}"
                    for term, count in sorted(bucket["terms"].items(), key=lambda kv: -kv[1])[:3]
                )
                + "）"
                if bucket["terms"]
                else ""
            )
        )
        if bucket["queues"]["C"]:
            lines.append(f"- 旧抽检样本：{bucket['queues']['C']} 条（重建后并入普通待决）")
        lines.append(
            f"- 校验：{bucket['errors']} ERROR / {bucket['warnings']} WARN / "
            f"{bucket['infos']} INFO"
        )
        lines.append("")

    lines.append("---")
    lines.append("")
    lines.append(
        "下一步：`python scripts/review.py list --pending-only`；"
        "可按族 `accept --family`（仍受 REVIEW/风险/格式/证据护栏限制）。"
    )
    lines.append("")
    return "\n".join(lines)


def write_summary(run_dir: Path, summary: dict[str, Any]) -> None:
    from common import write_text_atomic

    write_json_atomic(run_dir / "review_summary.json", summary, indent=2)
    write_text_atomic(run_dir / "review_summary.md", _summary_body(summary))


def _compare_summary(existing: dict[str, Any], current: dict[str, Any]) -> list[str]:
    mismatch: list[str] = []
    for field in ("totals",):
        if existing.get(field) != current.get(field):
            mismatch.append(field)
    existing_families = existing.get("families") or {}
    current_families = current.get("families") or {}
    if set(existing_families) != set(current_families):
        mismatch.append("families")
    else:
        for family in current_families:
            for field in ("total", "pending", "queues", "status"):
                if existing_families[family].get(field) != current_families[family].get(field):
                    mismatch.append(f"{family}.{field}")
    return mismatch


def cmd_summary(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    summary = compute_summary(run_dir, rows)
    if args.check:
        existing = read_json(run_dir / "review_summary.json", default=None)
        if not isinstance(existing, dict):
            raise CliError(
                "缺少 review_summary.json；先跑 review.py summary",
                ExitCode.VALIDATION_ERROR,
                code="SUMMARY_MISMATCH",
                next_command="python scripts/review.py summary",
            )
        mismatch = _compare_summary(existing, summary)
        if mismatch:
            raise CliError(
                "摘要与 review.csv 聚合不一致：" + ", ".join(mismatch[:6]),
                ExitCode.VALIDATION_ERROR,
                code="SUMMARY_MISMATCH",
                next_command="python scripts/review.py summary",
            )
        print("摘要与 review.csv 聚合一致")
        return ExitCode.OK

    write_summary(run_dir, summary)
    totals = summary["totals"]
    print(
        f"{summary['target']}：{totals['total']} 条；pending {totals['pending']}；"
        f"建议先看 {totals['queues']['A']} / 其余 "
        f"{totals['queues']['B'] + totals['queues']['C']}"
    )
    print(
        f"校验：ERROR {summary['validation']['errors']} / "
        f"WARN {summary['validation']['warnings']} / INFO {summary['validation']['infos']}"
    )
    ranked = sorted(
        summary["families"].items(),
        key=lambda item: (-(item[1]["queues"]["A"] + item[1]["pending"]), item[0]),
    )
    if ranked:
        print(
            "先看："
            + "、".join(
                f"{family}（提示 {bucket['queues']['A']}，pending {bucket['pending']}）"
                for family, bucket in ranked[:6]
            )
        )
    print(f"摘要：{pretty_relative(run_dir / 'review_summary.md')}")
    return ExitCode.OK


# ---------------------------------------------------------------------------
# list / set / reject / rework
# ---------------------------------------------------------------------------

def cmd_related(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    corpus = build_corpus(run_dir)
    if args.key not in corpus.entries:
        raise CliError(
            f"review.csv / main 中没有这个 key：{args.key}",
            ExitCode.ERROR,
            code="KEY_MISSING",
            next_command="python scripts/review.py list --pending-only",
        )
    items = related_for(
        corpus,
        args.key,
        old_term=args.old or "",
        new_term=args.new or "",
        limit=args.limit,
    )
    if args.json:
        print(json.dumps(items, ensure_ascii=False, indent=2))
        return ExitCode.OK
    shown = len(items)
    more = "（可能还有更多，加 --limit 查看）" if shown >= args.limit else ""
    print(
        f"{args.key} 的相关键：{shown} 条{more}（只读建议，不会自动改）"
    )
    if not items:
        print("  没有找到：它可能没有跨族术语/词根关系。")
    for item in items:
        reason = ", ".join(item.get("relations_text") or item["relations"])
        value = item.get("zh_cn") or item.get("current") or ""
        print(f"- {item['key']}  [{item['family']}]  关系：{reason}")
        if item.get("en_us") or value:
            print(f"    en={item.get('en_us') or '—'}")
            print(f"    zh={value or '—'}")
    return ExitCode.OK


def _format_row(row: dict[str, str]) -> str:
    proposed = row.get("proposed") or row.get("final_zh_meme") or "—"
    return (
        f"[{row.get('family')}] {row['key']}\n"
        f"  status={row.get('status')} decision={row.get('decision')} "
        f"模型自评={row.get('confidence') or '—'} flags={row.get('flags') or '—'}\n"
        f"  en_us={row.get('en_us') or '—'}\n"
        f"  zh_cn={row.get('zh_cn') or '—'}\n"
        f"  proposed={proposed}"
        + (f"\n  notes={row.get('notes')}" if row.get("notes") else "")
    )


def cmd_list(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    selected = [
        row
        for row in rows
        if (not args.family or row.get("family") == args.family)
        and (
            not args.pending_only
            or (row.get("decision") or "pending") in {"pending", "rework"}
        )
    ]
    total = len(selected)
    if args.limit:
        selected = selected[: args.limit]
    if args.json:
        print(json.dumps(selected, ensure_ascii=False, indent=2))
        return ExitCode.OK
    label = "全部"
    shown = f"（显示 {len(selected)} 条）" if args.limit else ""
    print(f"{run_dir.name}：{label} 共 {total} 条{shown}")
    for row in selected:
        print()
        print(_format_row(row))
    return ExitCode.OK


def _find_row(rows: list[dict[str, str]], key: str) -> dict[str, str]:
    for row in rows:
        if row["key"] == key:
            return row
    raise CliError(
        f"review.csv 中没有这个 key：{key}",
        ExitCode.ERROR,
        code="KEY_MISSING",
        next_command="python scripts/review.py list --pending-only",
    )


def _append_note(existing: str, note: str) -> str:
    existing = (existing or "").strip()
    if not existing:
        return note
    if note in existing:
        return existing
    return existing + "；" + note


def _save_after_edit(run_dir: Path, rows: list[dict[str, str]]) -> int:
    changed = write_review_if_changed(rows, run_dir / "review.csv")
    summary = compute_summary(run_dir, rows)
    write_summary(run_dir, summary)
    return 0 if changed else 0


def _apply_set(
    row: dict[str, str],
    *,
    value: str,
    notes: str | None = None,
    sfc: str | None = None,
    sfw: str | None = None,
    clear_overrides: bool = False,
    reviewer: str | None = None,
) -> None:
    """Mutate one review row as ``set`` does; shared by CLI and ``decide``."""
    if value == row.get("zh_cn"):
        row["status"] = "KEEP"
        row["decision"] = "accepted"
        row["final_zh_meme"] = ""
        row["proposed"] = value
        if notes:
            row["notes"] = _append_note(row.get("notes", ""), notes)
        row["notes"] = _append_note(
            row.get("notes", ""), "人工确认使用官方 zh_cn（按 KEEP 处理）"
        )
    else:
        row["decision"] = "edited"
        row["final_zh_meme"] = value
        if (row.get("status") or "") == "KEEP":
            row["status"] = "MODIFY"
        row["notes"] = notes if notes is not None else row.get("notes", "")
    if sfc is not None:
        row["sfc_value"] = sfc
    if sfw is not None:
        row["sfw_value"] = sfw
    if clear_overrides:
        row["sfc_value"] = ""
        row["sfw_value"] = ""
    row["reviewer"] = reviewer or row.get("reviewer") or "human"


def _apply_reject(
    row: dict[str, str], *, feedback: str, reviewer: str | None = None
) -> None:
    """Mutate one review row as ``reject`` does; shared by CLI and ``decide``."""
    row["decision"] = "rejected"
    row["final_zh_meme"] = ""
    row["feedback"] = feedback or row.get("feedback", "")
    row["reviewer"] = reviewer or row.get("reviewer") or "human"
    row["notes"] = _append_note(row.get("notes", ""), "人工拒绝")


def cmd_set(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    row = _find_row(rows, args.key)
    _apply_set(
        row,
        value=args.value,
        notes=args.notes,
        sfc=args.sfc,
        sfw=args.sfw,
        clear_overrides=args.clear_overrides,
        reviewer=args.reviewer,
    )
    _save_after_edit(run_dir, rows)
    print(f"已更新 {args.key}：decision={row['decision']} value={row.get('final_zh_meme') or row.get('proposed')}")
    return ExitCode.OK


def cmd_reject(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    row = _find_row(rows, args.key)
    _apply_reject(row, feedback=args.feedback, reviewer=args.reviewer)
    _save_after_edit(run_dir, rows)
    print(f"已拒绝 {args.key}；理由已写入 feedback")
    return ExitCode.OK


def cmd_rework(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    row = _find_row(rows, args.key)
    row["decision"] = "rework"
    row["final_zh_meme"] = ""
    row["feedback"] = args.feedback or row.get("feedback", "")
    row["reviewer"] = args.reviewer or row.get("reviewer") or "human"
    row["notes"] = _append_note(row.get("notes", ""), "打回回炉")
    _save_after_edit(run_dir, rows)
    print(f"已打回 {args.key}；进入回炉队列（不写 decisions.json）")
    return ExitCode.OK


# ---------------------------------------------------------------------------
# Offline sheet: decide in a browser, apply with ``decide --file``
# ---------------------------------------------------------------------------

SHEET_ACTIONS = frozenset({"keep", "value", "reject"})
SHEET_TEMPLATE_PATH = Path(__file__).resolve().parent / "sheet_template.html"


def _sheet_payload(
    run_dir: Path,
    rows: list[dict[str, str]],
    validation: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    open_rows = [
        row
        for row in rows
        if (row.get("decision") or "pending") in {"pending", "rework"}
    ]
    corpus = build_corpus(run_dir, main=load_main(), rows=rows)
    queue_order = {"A": 0, "B": 1, "C": 2}
    open_rows.sort(
        key=lambda row: (
            queue_order.get(row.get("queue") or "", 9),
            row.get("family") or "",
            row["key"],
        )
    )
    families = Counter(
        row.get("family") or family_of(row["key"]) for row in open_rows
    )
    queue_counts = Counter(row.get("queue") or "" for row in open_rows)
    payload_rows: list[dict[str, Any]] = []
    for row in open_rows:
        findings = validation.get(row["key"], [])
        decision = row.get("decision") or "pending"
        queue = row.get("queue") or ""
        locked = decision == "rework"
        proposed = row.get("proposed") or ""
        zh_cn = row.get("zh_cn") or ""
        suggestion = None
        if not locked:
            if proposed:
                suggestion = {"action": "candidate"}
            elif zh_cn:
                suggestion = {"action": "keep"}
        if locked:
            reason = "已回炉"
        elif queue == "A":
            reason = a_queue_reason(row, findings)
        else:
            reason = ""  # 未触发提示；UI 不显示队列标签
        payload_rows.append(
            {
                "key": row["key"],
                "queue": queue,
                "family": row.get("family") or family_of(row["key"]),
                "en_us": row.get("en_us") or "",
                "zh_cn": zh_cn,
                "proposed": proposed,
                "status": row.get("status") or "",
                "confidence": row.get("confidence") or "",
                "flags": parse_flags(row.get("flags")),
                "reason": reason,
                "findings": [
                    {
                        "severity": str(finding.get("severity") or ""),
                        "code": str(finding.get("code") or ""),
                        "message": str(finding.get("message") or ""),
                    }
                    for finding in findings
                ],
                "decision": decision,
                "locked": locked,
                "suggestion": suggestion,
                "related": related_for(corpus, row["key"], limit=12),
            }
        )
    return {
        "schema": 1,
        "version": version_from_run_dir(run_dir),
        "generated_at": now_iso(),
        "run": pretty_relative(run_dir),
        "rows": payload_rows,
        "stats": {
            "queues": dict(sorted(queue_counts.items())),
            "hint": sum(
                1 for row in payload_rows if row["reason"] and not row["locked"]
            ),
            "open": len(open_rows),
            "editable": sum(1 for row in payload_rows if not row["locked"]),
            "locked": sum(1 for row in payload_rows if row["locked"]),
            "related_pairs": sum(len(row["related"]) for row in payload_rows),
            "families": dict(sorted(families.items())),
        },
    }


def _json_for_html(payload: Any) -> str:
    """JSON that is safe inside a <script> block (no literal ``<``)."""
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return (
        text.replace("<", "\\u003c")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def render_sheet_html(payload: dict[str, Any]) -> str:
    try:
        template = SHEET_TEMPLATE_PATH.read_text(encoding="utf-8")
    except OSError as exc:
        raise CliError(
            f"决策单模板缺失或不可读：{SHEET_TEMPLATE_PATH}",
            ExitCode.ERROR,
            code="SHEET_TEMPLATE_MISSING",
        ) from exc
    if template.count("__SHEET_DATA__") != 1:
        raise CliError(
            f"决策单模板必须有且只有一个数据占位符：{SHEET_TEMPLATE_PATH}",
            ExitCode.ERROR,
            code="SHEET_TEMPLATE_INVALID",
        )
    return template.replace("__SHEET_DATA__", _json_for_html(payload))


def cmd_sheet(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    validation = load_validation_map(run_dir)
    payload = _sheet_payload(run_dir, rows, validation)
    out = Path(args.out).expanduser() if args.out else run_dir / "sheet.html"
    if not out.parent.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
    write_text_atomic(out, render_sheet_html(payload))
    stats = payload["stats"]
    print(
        f"✔ 已生成决策单 {pretty_relative(out)}："
        f"待决 {stats['open']} 条（建议先看 {stats['hint']}；"
        f"回炉只读 {stats['locked']}）"
    )
    print("  在浏览器中打开，导出 sheet-decisions-<version>.json 后运行：")
    print("  python scripts/review.py decide --file <导出的 json>")
    if args.open:
        try:
            webbrowser.open(out.resolve().as_uri())
        except (OSError, RuntimeError) as exc:  # pragma: no cover - env dependent
            print(f"  （无法自动打开浏览器：{exc}）")
    return ExitCode.OK


def _read_decisions_file(path: str) -> dict[str, Any]:
    decisions_path = Path(path).expanduser()
    if not decisions_path.exists():
        raise CliError(
            f"决策单不存在：{decisions_path}",
            ExitCode.ERROR,
            code="DECISIONS_MISSING",
            next_command="python scripts/review.py sheet",
        )
    try:
        data = json.loads(decisions_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CliError(
            f"决策单不是合法 JSON：{exc}",
            ExitCode.ERROR,
            code="DECISIONS_INVALID",
            next_command="重新导出 decisions.json",
        ) from exc
    if not isinstance(data, dict):
        raise CliError(
            "决策单顶层必须是对象",
            ExitCode.ERROR,
            code="DECISIONS_INVALID",
        )
    return data


def _decide_value(row: dict[str, str], action: str, item: dict[str, Any]) -> str:
    if action == "keep":
        value = row.get("zh_cn") or ""
        if not value:
            raise ValueError("该条没有官方 zh_cn，不能选「官方」")
        return value
    if action == "reject":
        return ""
    raw = item.get("value")
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("action=value 需要非空 value")
    return raw


def _already_applied(
    row: dict[str, str], action: str, value: str
) -> bool:
    decision = row.get("decision") or "pending"
    if action == "reject":
        return decision == "rejected"
    if action == "keep":
        return decision == "accepted" and (row.get("status") or "") == "KEEP"
    if value == (row.get("zh_cn") or ""):
        return decision == "accepted" and (row.get("status") or "") == "KEEP"
    return decision == "edited" and (row.get("final_zh_meme") or "") == value


def _expect_mismatch(
    row: dict[str, str], expect: Any
) -> str | None:
    if expect is None:
        return None
    if not isinstance(expect, dict):
        return "expect 必须是对象"
    for field in ("decision", "proposed", "zh_cn", "status"):
        if field in expect and str(expect.get(field) or "") != str(
            row.get(field) or ""
        ):
            return f"决策单已过期（{field} 已变化），请重新生成 sheet"
    return None


def cmd_decide(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    data = _read_decisions_file(args.file)
    version = version_from_run_dir(run_dir)
    file_version = str(data.get("version") or "").strip()
    if file_version and file_version != version:
        raise CliError(
            f"决策单属于 {file_version}，当前运行是 {version}",
            ExitCode.ERROR,
            code="VERSION_MISMATCH",
            next_command=f"python scripts/review.py sheet --run runs/{version}",
        )
    items = data.get("decisions")
    if not isinstance(items, list) or not items:
        raise CliError(
            "决策单没有 decisions 条目",
            ExitCode.ERROR,
            code="DECISIONS_EMPTY",
            next_command="在决策单里做出选择后重新导出",
        )

    rows = read_review(run_dir / "review.csv")
    by_key = {row["key"]: row for row in rows}
    reviewer = args.reviewer or str(data.get("reviewer") or "") or None
    applied: list[str] = []
    skipped: list[dict[str, str]] = []
    failed: list[dict[str, str]] = []
    seen: set[str] = set()

    def fail(key: str, code: str, message: str) -> None:
        failed.append({"key": key, "code": code, "message": message})

    for raw_item in items:
        if not isinstance(raw_item, dict):
            fail("", "INVALID_ITEM", "decisions 条目必须是对象")
            continue
        key = str(raw_item.get("key") or "").strip()
        action = str(raw_item.get("action") or "").strip()
        if not key:
            fail("", "KEY_MISSING", "条目缺少 key")
            continue
        if key in seen:
            fail(key, "DUPLICATE", "同一 key 在决策单里出现多次")
            continue
        seen.add(key)
        row = by_key.get(key)
        if row is None:
            fail(key, "KEY_MISSING", "review.csv 中没有这个 key")
            continue
        if action not in SHEET_ACTIONS:
            fail(key, "INVALID_ACTION", f"未知 action：{action or '（空）'}")
            continue
        try:
            value = _decide_value(row, action, raw_item)
        except ValueError as exc:
            fail(key, "INVALID_VALUE", str(exc))
            continue

        mismatch = _expect_mismatch(row, raw_item.get("expect"))
        if (row.get("decision") or "pending") != "pending":
            # Re-applying the same file is a no-op, not a stale conflict: the
            # expectation describes the row *before* the first apply.
            if _already_applied(row, action, value):
                skipped.append({"key": key, "code": "ALREADY", "message": "已应用过"})
            else:
                fail(
                    key,
                    "ALREADY_DECIDED",
                    f"已裁决为 {row.get('decision')}，不覆盖",
                )
            continue

        if mismatch:
            fail(key, "STALE", mismatch)
            continue

        if not args.dry_run:
            notes = str(raw_item.get("notes") or "").strip()
            if action in {"keep", "value"}:
                _apply_set(
                    row,
                    value=value,
                    notes=notes or None,
                    reviewer=reviewer,
                )
            else:
                _apply_reject(
                    row,
                    feedback=str(raw_item.get("feedback") or ""),
                    reviewer=reviewer,
                )
        applied.append(key)

    if applied and not args.dry_run:
        _save_after_edit(run_dir, rows)

    result = {
        "version": version,
        "file": pretty_relative(Path(args.file).expanduser()),
        "dry_run": bool(args.dry_run),
        "applied": applied,
        "skipped": skipped,
        "failed": failed,
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(
            f"决策单 {pretty_relative(Path(args.file).expanduser())}：{len(items)} 条"
        )
        print(
            f"  应用 {len(applied)} / 跳过 {len(skipped)}（已应用）/ 失败 {len(failed)}"
        )
        for item in failed[:20]:
            label = item["key"] or "（无 key）"
            print(f"  - {label}：{item['message']}（{item['code']}）")
        if len(failed) > 20:
            print(f"  …… 另有 {len(failed) - 20} 条失败")
        if args.dry_run:
            print("  dry-run：未写盘")
        elif applied:
            print(f"  已写入 {pretty_relative(run_dir / 'review.csv')} 并更新摘要")
        if failed:
            print("  下一步：修正上面的条目后重新导出")
        else:
            print("  下一步：python scripts/review.py status")
    return ExitCode.ERROR if failed else ExitCode.OK


# ---------------------------------------------------------------------------
# accept / unaccept
# ---------------------------------------------------------------------------

BATCH_NOTE_RE = re.compile(r"批量接受（queue=B, (.+?)）")


def _batch_note(timestamp: str) -> str:
    return f"批量接受（queue=B, {timestamp}）"


def _strip_batch_note(notes: str) -> str:
    text = BATCH_NOTE_RE.sub("", notes or "")
    text = re.sub(r"^；|；$", "", text.strip())
    return text.strip()


def cmd_accept(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    candidates = load_candidates_map(run_dir)
    validation = load_validation_map(run_dir)
    family = args.family
    family_rows = [row for row in rows if row.get("family") == family]
    if not family_rows:
        raise CliError(
            f"没有这个族：{family}",
            ExitCode.ERROR,
            code="FAMILY_NOT_FOUND",
            next_command="python scripts/review.py summary",
        )

    eligible: list[dict[str, str]] = []
    skipped: list[tuple[dict[str, str], list[str]]] = []
    already = 0
    include_modify = bool(getattr(args, "include_modify", False))
    for row in family_rows:
        if (
            (row.get("status") or "").upper() == "MODIFY"
            and not include_modify
            and (row.get("decision") or "pending") == "pending"
        ):
            skipped.append(
                (row, ["MODIFY 默认逐条；确认批量可加 --include-modify"])
            )
            continue
        reasons = bulk_ineligible_reasons(row, candidates.get(row["key"]), validation)
        if reasons:
            if (row.get("decision") or "") == "accepted" and row.get("reviewer") == f"bulk:{family}":
                already += 1
            elif (row.get("decision") or "pending") == "pending":
                skipped.append((row, reasons))
        else:
            eligible.append(row)

    timestamp = now_iso()
    note = _batch_note(timestamp)
    changed_rows: list[dict[str, str]] = []
    for row in eligible:
        if (
            row.get("decision") == "accepted"
            and row.get("reviewer") == f"bulk:{family}"
        ):
            already += 1
            continue
        row["decision"] = "accepted"
        row["reviewer"] = f"bulk:{family}"
        row["notes"] = _append_note(row.get("notes", ""), note)
        if not row.get("final_zh_meme") and not row.get("proposed"):
            row["final_zh_meme"] = row.get("zh_cn", "")
        changed_rows.append(row)

    if not changed_rows:
        pending = [
            row
            for row in family_rows
            if (row.get("decision") or "pending") == "pending"
        ]
        if already or not pending:
            print(f"{family}：没有待批量接受的条目（无改动）")
            return ExitCode.OK
        details = "\n".join(
            f"- {row['key']}: " + "; ".join(reasons)
            for row, reasons in skipped[:10]
        )
        raise CliError(
            f"{family} 没有可批量接受的条目（{len(skipped)} 条需逐条或未过护栏）",
            ExitCode.VALIDATION_ERROR,
            code="BULK_INELIGIBLE",
            detail=details,
            next_command="python scripts/review.py list --pending-only",
        )

    _save_after_edit(run_dir, rows)
    print(
        f"{family}：批量接受 {len(changed_rows)} 条（reviewer=bulk:{family}, {timestamp}）"
    )
    if skipped:
        print(f"  护栏拦下 {len(skipped)} 条（需要逐条判断）：")
        for row, reasons in skipped[:8]:
            print(f"  - {row['key']}: " + "; ".join(reasons))
    return ExitCode.OK


def _parse_since(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise CliError(
            f"--since 不是合法 ISO 时间：{value}",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
            next_command="python scripts/review.py unaccept --family <f> --since 2026-12-04T15:00:00+08:00",
        ) from exc


def cmd_unaccept(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    since = _parse_since(args.since)
    family = args.family
    reverted = 0
    for row in rows:
        if row.get("reviewer") != f"bulk:{family}":
            continue
        stamps = BATCH_NOTE_RE.findall(row.get("notes") or "")
        if stamps and since is not None:
            parsed_stamps = []
            for raw_stamp in stamps:
                try:
                    parsed_stamps.append(datetime.fromisoformat(raw_stamp))
                except ValueError:
                    pass
            if parsed_stamps and max(parsed_stamps) < since:
                continue
        row["decision"] = "pending"
        row["reviewer"] = ""
        row["notes"] = _strip_batch_note(row.get("notes", ""))
        reverted += 1
    if reverted:
        _save_after_edit(run_dir, rows)
        print(f"{family}：撤销 {reverted} 条批量接受，已回到 pending")
    else:
        print(f"{family}：没有匹配的批量接受记录（无改动）")
    return ExitCode.OK


# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------

def cmd_status(args: argparse.Namespace) -> int:
    run_dir = select_run(args.run)
    rows = read_review(run_dir / "review.csv")
    totals = Counter()
    for row in rows:
        decision = row.get("decision") or "pending"
        totals[decision] += 1
        totals[f"queue:{row.get('queue')}"] += 1
    pending = totals.get("pending", 0)
    rework = totals.get("rework", 0)
    vsummary = validation_summary(run_dir)
    print(f"{version_from_run_dir(run_dir)}：{len(rows)} 条")
    print(
        f"  pending {pending} / rework {rework} / accepted {totals.get('accepted', 0)} / "
        f"edited {totals.get('edited', 0)} / rejected {totals.get('rejected', 0)}"
    )
    print(
        f"  建议先看 {totals.get('queue:A', 0)} / 其余 "
        f"{totals.get('queue:B', 0) + totals.get('queue:C', 0)}"
    )
    print(
        f"  validation ERROR {vsummary['errors']} / WARN {vsummary['warnings']} / "
        f"INFO {vsummary['infos']}"
    )
    if pending or rework:
        print("可 apply：否（还有未裁决条目）")
        return ExitCode.PENDING_REVIEW
    if vsummary["errors"]:
        print("可 apply：否（校验有 ERROR）")
        return ExitCode.VALIDATION_ERROR
    print("可 apply：是")
    return ExitCode.OK


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--run", default=None, help="运行目录；默认最近一次 runs/*")

    parser = argparse.ArgumentParser(description="评审接口（只读写 review.csv）")
    subparsers = parser.add_subparsers(dest="command", required=True)

    build = subparsers.add_parser("build", parents=[common], help="候选 -> review.csv（内部）")
    build.add_argument("run_pos", nargs="?", default=None, help=argparse.SUPPRESS)
    build.add_argument("--reset", action="store_true", help="丢弃已有评审决定，全部重建")
    build.set_defaults(func=cmd_build)

    summary = subparsers.add_parser("summary", parents=[common], help="分族摘要")
    summary.add_argument("--check", action="store_true", help="断言摘要与 CSV 聚合一致")
    summary.set_defaults(func=cmd_summary)

    listing = subparsers.add_parser("list", parents=[common], help="列出条目")
    listing.add_argument("--family")
    listing.add_argument("--pending-only", action="store_true")
    listing.add_argument("--limit", type=int, default=0)
    listing.add_argument("--json", action="store_true")
    listing.set_defaults(func=cmd_list)

    setter = subparsers.add_parser("set", parents=[common], help="设定最终值")
    setter.add_argument("--key", required=True)
    setter.add_argument("--value", required=True)
    setter.add_argument("--notes")
    setter.add_argument("--sfc")
    setter.add_argument("--sfw")
    setter.add_argument("--clear-overrides", action="store_true")
    setter.add_argument("--reviewer")
    setter.set_defaults(func=cmd_set)

    reject = subparsers.add_parser("reject", parents=[common], help="拒绝")
    reject.add_argument("--key", required=True)
    reject.add_argument("--feedback", default="")
    reject.add_argument("--reviewer")
    reject.set_defaults(func=cmd_reject)

    rework = subparsers.add_parser("rework", parents=[common], help="打回回炉")
    rework.add_argument("--key", required=True)
    rework.add_argument("--feedback", default="")
    rework.add_argument("--reviewer")
    rework.set_defaults(func=cmd_rework)

    related = subparsers.add_parser(
        "related", parents=[common], help="按术语/关系找相关键（只读）"
    )
    related.add_argument("--key", required=True)
    related.add_argument("--old", default=None, help="旧术语（中文，可选）")
    related.add_argument("--new", default=None, help="新术语（中文，可选）")
    related.add_argument("--limit", type=int, default=12)
    related.add_argument("--json", action="store_true")
    related.set_defaults(func=cmd_related)

    sheet = subparsers.add_parser(
        "sheet", parents=[common], help="生成离线评审网页（全部待决）"
    )
    sheet.add_argument("run_pos", nargs="?", default=None, help=argparse.SUPPRESS)
    sheet.add_argument("--out", default=None, help="输出路径；默认 runs/<version>/sheet.html")
    sheet.add_argument("--open", action="store_true", help="生成后用浏览器打开")
    sheet.set_defaults(func=cmd_sheet)

    decide = subparsers.add_parser(
        "decide", parents=[common], help="应用网页导出的 decisions.json"
    )
    decide.add_argument("run_pos", nargs="?", default=None, help=argparse.SUPPRESS)
    decide.add_argument("--file", required=True, help="网页导出的 decisions.json")
    decide.add_argument("--dry-run", action="store_true", help="只校验，不写盘")
    decide.add_argument("--reviewer", default=None, help="写入 reviewer 字段")
    decide.add_argument("--json", action="store_true", help="输出机器可读结果")
    decide.set_defaults(func=cmd_decide)

    accept = subparsers.add_parser("accept", parents=[common], help="按族批量接受 KEEP（MODIFY 需逐条或 --include-modify）")
    accept.add_argument("--family", required=True)
    accept.add_argument(
        "--include-modify",
        action="store_true",
        help="连 MODIFY 一起批量接受（默认只批 KEEP）",
    )
    accept.set_defaults(func=cmd_accept)

    unaccept = subparsers.add_parser("unaccept", parents=[common], help="撤销批量接受")
    unaccept.add_argument("--family", required=True)
    unaccept.add_argument("--since", default=None, help="只回滚该时间之后的批次")
    unaccept.set_defaults(func=cmd_unaccept)

    status = subparsers.add_parser("status", parents=[common], help="还剩多少 / 能否 apply")
    status.set_defaults(func=cmd_status)
    return parser


def main() -> int:
    ensure_tool_dependencies()
    parser = build_parser()
    args = parser.parse_args()
    # ``review.py build runs/<v>`` also accepts a positional run.
    if getattr(args, "run_pos", None):
        args.run = args.run_pos
    return int(args.func(args))


if __name__ == "__main__":
    cli(main)
