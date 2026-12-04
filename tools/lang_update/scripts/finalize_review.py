#!/usr/bin/env python3
"""Stage 5: turn ``review.csv`` into ``decisions.json``.

    python scripts/finalize_review.py runs/26.4-rc-1

Refuses to write while any row is ``pending`` or ``rework`` (exit 2).
``decisions.json`` is the *only* input of ``apply.py``.
"""

from __future__ import annotations

import argparse
import csv
import io
from collections import Counter
from pathlib import Path
from typing import Any

from common import (
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    load_progress,
    mark_stage,
    now_iso,
    pretty_relative,
    read_json,
    read_review,
    require_run_dir,
    save_progress,
    sha1_text,
    stage_three_lines,
    version_from_run_dir,
    write_json_atomic,
)


def feedback_id_for(key: str, comment: str) -> str:
    return "fb-" + sha1_text(f"{key}\0{comment}")[:12]


def _row_value(row: dict[str, str]) -> str:
    """Return the effective final value, or ``""`` when not applicable."""

    value = row.get("final_zh_meme") or ""
    if value:
        return value
    status = (row.get("status") or "").upper()
    if status == "KEEP":
        return row.get("zh_cn") or row.get("proposed") or ""
    return row.get("proposed") or ""


def finalize(
    run_dir: Path,
    *,
    include_rework: bool = False,
) -> dict[str, Any]:
    target = version_from_run_dir(run_dir)
    rows = read_review(run_dir / "review.csv")
    vanilla = ensure_vanilla(target, verbose=False)
    zh_cn = vanilla["zh_cn"]

    pending = [row for row in rows if (row.get("decision") or "pending") == "pending"]
    rework = [row for row in rows if (row.get("decision") or "") == "rework"]
    if pending or rework:
        raise CliError(
            f"还有 {len(pending)} 条 pending、{len(rework)} 条 rework；不能落 decisions",
            ExitCode.PENDING_REVIEW,
            code="PENDING_REVIEW",
            detail=(
                "pending 示例：" + ", ".join(row["key"] for row in pending[:5])
                if pending
                else None
            ),
            next_command="python scripts/review.py status",
        )

    entries: dict[str, dict[str, Any]] = {}
    errors: list[str] = []
    counts: Counter[str] = Counter()
    for row in rows:
        key = row["key"]
        decision = (row.get("decision") or "pending").strip()
        status = (row.get("status") or "").strip().upper()
        if decision == "rejected":
            counts["rejected"] += 1
            continue
        if status == "SKIP":
            counts["skipped"] += 1
            continue
        if decision not in {"accepted", "edited"}:
            continue
        if key in entries:
            errors.append(f"{key}: review.csv 中重复出现")
            continue
        value = _row_value(row)
        if not value:
            errors.append(f"{key}: {decision} 但没有最终值")
            continue

        source = status or "MODIFY"
        if source == "KEEP" and value != zh_cn.get(key):
            errors.append(f"{key}: KEEP 的值必须等于 zh_cn")
            continue
        if source == "MODIFY" and value == zh_cn.get(key):
            # A human may deliberately keep the official value; record it as
            # KEEP so decisions stay self-consistent.
            source = "KEEP"
        if source == "KEEP" and value != zh_cn.get(key):
            errors.append(f"{key}: 规范化后 KEEP 仍不等于 zh_cn")
            continue

        feedback = row.get("feedback") or ""
        entries[key] = {
            "value": value,
            "source": source,
            "decision": decision,
            "sfc_value": row.get("sfc_value") or None,
            "sfw_value": row.get("sfw_value") or None,
            "term_revision_id": row.get("term_revision_id") or None,
            "feedback_id": feedback_id_for(key, feedback) if feedback else None,
            "reviewer": row.get("reviewer") or "human",
            "notes": row.get("notes") or "",
        }
        counts[decision] += 1
        counts[f"source:{source}"] += 1

    if errors:
        raise CliError(
            f"{len(errors)} 条 decisions 不合法",
            ExitCode.VALIDATION_ERROR,
            code="VALIDATION_ERROR",
            detail="\n".join(errors[:10]),
            next_command="python scripts/review.py list --pending-only",
        )

    if include_rework:
        rework_csv = run_dir / "rework-review.csv"
        if rework_csv.exists():
            text = rework_csv.read_text(encoding="utf-8")
            rework_rows = list(csv.DictReader(io.StringIO(text)))
            pending_rework = [
                r for r in rework_rows if (r.get("decision") or "pending") == "pending"
            ]
            if pending_rework:
                raise CliError(
                    f"rework-review.csv 还有 {len(pending_rework)} 条 pending",
                    ExitCode.PENDING_REVIEW,
                    code="REWORK_INCOMPLETE",
                    next_command="python scripts/review.py list --pending-only",
                )
            for row in rework_rows:
                if (row.get("decision") or "") not in {"accepted", "edited"}:
                    continue
                key = row.get("key") or ""
                value = row.get("proposed") or ""
                if key and value:
                    # A rework round supersedes an earlier decision for the
                    # same key; keep the audit fields from the rework row.
                    entries[key] = {
                        "value": value,
                        "source": "MODIFY",
                        "decision": row.get("decision"),
                        "sfc_value": row.get("sfc_value") or None,
                        "sfw_value": row.get("sfw_value") or None,
                        "term_revision_id": row.get("term_revision_id") or None,
                        "feedback_id": None,
                        "reviewer": row.get("reviewer") or "human",
                        "notes": row.get("notes") or "",
                    }
                    counts[row.get("decision") or "accepted"] += 1

    decisions = {
        "schema": 1,
        "target": target,
        "generated_at": now_iso(),
        "counts": dict(counts),
        "entries": {key: entries[key] for key in sorted(entries)},
    }
    return decisions


def main() -> int:
    parser = argparse.ArgumentParser(
        description="review.csv -> decisions.json（pending/rework 会拒绝）"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument(
        "--rework",
        action="store_true",
        help="同时合并 rework-review.csv 的 accepted/edited 条目",
    )
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    decisions = finalize(run_dir, include_rework=args.rework)
    write_json_atomic(run_dir / "decisions.json", decisions, indent=2)

    target = version_from_run_dir(run_dir)
    progress = load_progress(run_dir, target)
    mark_stage(
        run_dir,
        progress,
        "finalize",
        "done",
        entries=len(decisions["entries"]),
        counts=decisions["counts"],
    )
    save_progress(run_dir, progress)

    counts = decisions["counts"]
    stage_three_lines(
        f"落 decisions {target} → {pretty_relative(run_dir / 'decisions.json')}",
        (
            f"entries {len(decisions['entries'])} / accepted {counts.get('accepted', 0)} / "
            f"edited {counts.get('edited', 0)} / rejected {counts.get('rejected', 0)} / "
            f"skipped {counts.get('skipped', 0)}"
        ),
        f"python scripts/apply.py runs/{target} --write",
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
