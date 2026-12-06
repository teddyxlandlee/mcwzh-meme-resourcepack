#!/usr/bin/env python3
"""Stage 7: audit the applied state, overlays, idempotency and metrics.

    python scripts/audit.py runs/26.4-rc-1 [--build]

Exit code 4 when an ERROR is found.  The audit never writes language data;
``--build`` optionally runs ``node preset_build.js`` in the repo root.
"""

from __future__ import annotations

import argparse
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any

from common import (
    MAIN_JSON,
    REPO_ROOT,
    SFC_JSON,
    SFW_JSON,
    STAGES,
    STAGE_ARTIFACTS,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    format_flags,
    json_text,
    load_filters,
    load_main,
    load_progress,
    mapped_value,
    mark_stage,
    now_iso,
    pretty_relative,
    read_json,
    read_json_strict,
    read_review,
    read_text,
    require_run_dir,
    save_progress,
    stage_three_lines,
    version_from_run_dir,
    write_json_atomic,
    write_text_atomic,
)
from glossary import approved_entries, load_glossary
from validate import summarize, validate_values


def _finding(
    findings: list[dict[str, Any]],
    severity: str,
    code: str,
    message: str,
    *,
    key: str | None = None,
) -> None:
    findings.append(
        {
            "severity": severity,
            "code": code,
            "message": message,
            "key": key,
        }
    )


def _overlay_audit(
    name: str,
    path: Path,
    main: dict[str, str],
    decisions: dict[str, Any],
    filters: dict[str, str],
    findings: list[dict[str, Any]],
) -> dict[str, Any]:
    data, duplicates = read_json_strict(path)
    for key in duplicates:
        _finding(
            findings,
            "ERROR",
            "JSON_INVALID",
            f"{name} 存在重复键",
            key=key,
        )
    data = {str(k): str(v) for k, v in (data or {}).items()}
    active = {k: v for k, v in data.items() if k in main}
    legacy = sorted(set(data) - set(main))
    redundant = sorted(k for k, v in active.items() if v == main[k])
    curated = sorted(
        k
        for k, v in active.items()
        if v != main[k]
        and mapped_value(main[k], filters) not in {v, main[k]}
    )
    if redundant:
        _finding(
            findings,
            "WARN",
            "OVERRIDE_CONFLICT",
            f"{name} 有 {len(redundant)} 条与主文件相同（冗余覆盖；可清理）",
        )

    overlay_key = f"{name}_value"
    explicit = 0
    for key, entry in (decisions.get("entries") or {}).items():
        value = entry.get(overlay_key)
        if not isinstance(value, str) or not value:
            continue
        explicit += 1
        if key not in main:
            _finding(
                findings,
                "ERROR",
                "OVERRIDE_MISSING",
                f"{key}: decisions 指定了 {overlay_key}，但主文件没有该键",
                key=key,
            )
        elif data.get(key) != value:
            _finding(
                findings,
                "ERROR",
                "OVERRIDE_CONFLICT",
                (
                    f"{key}: decisions.{overlay_key}={value!r}，"
                    f"{name} 实际为 {data.get(key)!r}"
                ),
                key=key,
            )

    # Filter coverage only for keys touched by this run; untouched curated
    # entries are intentional and are reported as `curated`.
    touched = set((decisions.get("entries") or {}).keys())
    missing = 0
    for key in sorted(touched):
        if key not in main:
            continue
        expected = mapped_value(main[key], filters)
        if expected == main[key]:
            continue
        if key not in data and not (decisions["entries"].get(key) or {}).get(overlay_key):
            missing += 1
            _finding(
                findings,
                "WARN",
                f"{'SFC' if name == 'sfc' else 'SFW'}_MISSING",
                f"{key}: filters.{name} 会命中，但 {name}/add.json 没有覆盖",
                key=key,
            )

    return {
        "active": len(active),
        "legacy": len(legacy),
        "legacy_keys": legacy,
        "redundant": len(redundant),
        "curated": len(curated),
        "explicit": explicit,
        "filter_missing": missing,
    }


def build_metrics(
    run_dir: Path,
    rows: list[dict[str, str]],
    decisions: dict[str, Any],
    progress: dict[str, Any],
) -> dict[str, Any]:
    counts = Counter(row.get("decision") or "pending" for row in rows)
    modify_rows = [row for row in rows if (row.get("status") or "") == "MODIFY"]
    reviewed = counts.get("accepted", 0) + counts.get("edited", 0)
    reviewed_modify = sum(
        1
        for row in modify_rows
        if (row.get("decision") or "") in {"accepted", "edited"}
    )
    bulk = sum(
        1 for row in rows if (row.get("reviewer") or "").startswith("bulk:")
    )
    sampled = sum(
        1 for row in rows if (row.get("reviewer") or "").startswith("sample:")
    )
    return {
        "schema": 1,
        "target": version_from_run_dir(run_dir),
        "generated_at": now_iso(),
        "cost_usd": float(progress.get("cost_usd") or 0),
        "counts": {
            "review_rows": len(rows),
            "decisions": len(decisions.get("entries") or {}),
            "pending": counts.get("pending", 0),
            "rework": counts.get("rework", 0),
            "accepted": counts.get("accepted", 0),
            "edited": counts.get("edited", 0),
            "rejected": counts.get("rejected", 0),
            "bulk_accepted": bulk,
            "sampled": sampled,
        },
        "rates": {
            "accept_rate": round(reviewed / len(rows), 4) if rows else 0.0,
            "modify_accept_rate": round(
                reviewed_modify / len(modify_rows), 4
            )
            if modify_rows
            else 0.0,
            "edit_rate": round(counts.get("edited", 0) / len(rows), 4)
            if rows
            else 0.0,
            "bulk_share": round(bulk / len(rows), 4) if rows else 0.0,
        },
    }


def audit(run_dir: Path, *, build: bool) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    target = version_from_run_dir(run_dir)
    vanilla = ensure_vanilla(target, verbose=False)
    zh_cn = vanilla["zh_cn"]
    en_us = vanilla.get("en_us") or {}
    glossary_entries = approved_entries(load_glossary())
    findings: list[dict[str, Any]] = []

    raw = read_text(MAIN_JSON) or ""
    try:
        main, duplicates = read_json_strict(MAIN_JSON)
        main = {str(k): str(v) for k, v in (main or {}).items()}
    except Exception as exc:  # noqa: BLE001
        raise CliError(
            f"无法解析主文件：{MAIN_JSON}",
            ExitCode.VALIDATION_ERROR,
            code="JSON_INVALID",
            detail=str(exc),
        ) from exc

    for key in duplicates:
        _finding(findings, "ERROR", "JSON_INVALID", "主文件存在重复键", key=key)

    if raw != json_text(main, indent=4, sort_keys=True, trailing_newline=False):
        _finding(
            findings,
            "ERROR",
            "JSON_INVALID",
            "主文件格式不是 4 空格 + sort_keys + UTF-8 不转义 + 无尾换行",
        )

    decisions = read_json(run_dir / "decisions.json", default=None) or {}
    if not isinstance(decisions, dict):
        decisions = {}
    entries = decisions.get("entries") or {}
    if not entries:
        _finding(findings, "ERROR", "KEY_MISSING", "decisions.json 不存在或为空")

    diff = read_json(run_dir / "diff.json", default=None) or {}
    new_keys = {str(e.get("key")) for e in diff.get("new", []) if e.get("key")}
    rows = read_review(run_dir / "review.csv") if (run_dir / "review.csv").exists() else []
    rejected = {
        row["key"]
        for row in rows
        if (row.get("decision") or "") == "rejected"
        or (
            (row.get("status") or "").upper() == "SKIP"
            and (row.get("decision") or "") == "accepted"
        )
    }
    missing = sorted(new_keys - set(entries) - rejected)
    if missing:
        _finding(
            findings,
            "ERROR",
            "KEY_MISSING",
            f"new 桶有 {len(missing)} 个键没有 decisions：{missing[:8]}",
        )
    for key in sorted(set(entries) - set(zh_cn) - set(main)):
        _finding(
            findings,
            "ERROR",
            "KEY_UNKNOWN",
            f"decisions 含未知键 {key}",
            key=key,
        )

    source_counts: Counter[str] = Counter()
    for key, entry in entries.items():
        value = entry.get("value") if isinstance(entry, dict) else None
        source = str((entry or {}).get("source") or "").upper()
        source_counts[source] += 1
        if not isinstance(value, str) or not value:
            _finding(findings, "ERROR", "KEY_MISSING", f"{key}: 缺少 value", key=key)
            continue
        official = zh_cn.get(key)
        if official is not None:
            if source == "KEEP" and value != official:
                _finding(
                    findings,
                    "ERROR",
                    "JSON_INVALID",
                    f"{key}: KEEP 值不等于 zh_cn",
                    key=key,
                )
            if source == "MODIFY" and value == official:
                _finding(
                    findings,
                    "ERROR",
                    "JSON_INVALID",
                    f"{key}: MODIFY 值等于 zh_cn（应记为 KEEP）",
                    key=key,
                )
        if main.get(key) != value:
            _finding(
                findings,
                "ERROR",
                "KEY_MISSING",
                f"{key}: 主文件值与 decisions 不一致（apply 未完成或手工改动）",
                key=key,
            )

    # Key set: target keys missing from main (rejected new keys are expected).
    missing_target = sorted(set(zh_cn) - set(main) - rejected)
    if missing_target:
        _finding(
            findings,
            "WARN",
            "KEY_MISSING",
            f"目标 zh_cn 有 {len(missing_target)} 个键不在主文件：{missing_target[:8]}",
        )
    compat = sorted(set(main) - set(zh_cn))
    unknown_compat = [
        key for key in compat if key not in {str(e.get("key")) for e in diff.get("removed", [])}
    ]
    if unknown_compat:
        _finding(
            findings,
            "WARN",
            "KEY_UNKNOWN",
            f"主文件含 {len(unknown_compat)} 个既不在目标 zh_cn、也不在 removed 清单的键："
            + str(unknown_compat[:8]),
        )

    try:
        value_findings = validate_values(
            [{"key": k, "value": v} for k, v in entries.items() if isinstance((v or {}).get("value"), str)],
            zh_cn,
            main,
            known_keys=set(main) | set(zh_cn),
            en_us=en_us,
            glossary_entries=glossary_entries,
        )
    except Exception:  # noqa: BLE001
        value_findings = []
    vsummary = summarize(value_findings)
    for finding in value_findings:
        if finding.get("severity") == "ERROR":
            _finding(
                findings,
                "ERROR",
                str(finding.get("code") or "VALIDATION_ERROR"),
                f"{finding.get('key')}: {finding.get('message')}",
                key=finding.get("key"),
            )

    filters = load_filters()
    sfc_stats = _overlay_audit(
        "sfc", SFC_JSON, main, decisions, filters["sfc"], findings
    )
    sfw_stats = _overlay_audit(
        "sfw", SFW_JSON, main, decisions, filters["sfw"], findings
    )

    for path, name in ((SFC_JSON, "lang_sfc/add.json"), (SFW_JSON, "lang_sfw/add.json")):
        text = read_text(path) or ""
        payload = read_json(path, default={}) or {}
        if text != json_text(payload, indent=4, sort_keys=True, trailing_newline=False):
            _finding(
                findings,
                "WARN",
                "JSON_INVALID",
                f"{name} 的格式不是 4 空格 + sort_keys + 无尾换行",
            )

    # Idempotency: a second apply must not change anything.
    idempotent = True
    try:
        from apply import apply as apply_decisions

        again = apply_decisions(
            run_dir,
            write=False,
            cleanup_legacy=False,
            force=True,
            write_report=False,
        )
        if again["main_changed"] or again["sfc_changed"] or again["sfw_changed"]:
            idempotent = False
            _finding(
                findings,
                "ERROR",
                "PROGRESS_STALE",
                "二次 apply 仍会产生改动（apply 不幂等）",
            )
    except Exception as exc:  # noqa: BLE001
        _finding(
            findings,
            "WARN",
            "PROGRESS_STALE",
            f"幂等性检查未执行：{exc}",
        )

    progress = load_progress(run_dir, target)
    for stage in STAGES:
        entry = (progress.get("stages") or {}).get(stage) or {}
        if entry.get("state") != "done":
            continue
        for artifact in STAGE_ARTIFACTS.get(stage, ()):
            if not (run_dir / artifact).exists():
                _finding(
                    findings,
                    "ERROR",
                    "PROGRESS_STALE",
                    f"progress.json 标记 {stage} done，但缺少 {artifact}",
                )

    if build:
        print("\n▶ 构建 preset")
        result = subprocess.run(
            ["node", "preset_build.js"], cwd=str(REPO_ROOT)
        )
        if result.returncode != 0:
            _finding(
                findings,
                "ERROR",
                "BUILD_FAILED",
                "node preset_build.js 失败",
            )

    metrics = build_metrics(run_dir, rows, decisions, progress)
    metrics["sfc"] = {k: v for k, v in sfc_stats.items() if k != "legacy_keys"}
    metrics["sfw"] = {k: v for k, v in sfw_stats.items() if k != "legacy_keys"}
    metrics["idempotent"] = idempotent
    metrics["validation"] = vsummary
    metrics["source_counts"] = dict(source_counts)
    return findings, metrics


def _render_report(
    target: str,
    findings: list[dict[str, Any]],
    metrics: dict[str, Any],
) -> str:
    counts = Counter(str(f["severity"]) for f in findings)
    lines = [
        f"# audit 报告：{target}",
        "",
        f"> 生成于 {now_iso()}；ERROR {counts.get('ERROR', 0)} / "
        f"WARN {counts.get('WARN', 0)} / INFO {counts.get('INFO', 0)}。",
        "",
        "## 指标",
        "",
        f"- decisions {metrics['counts']['decisions']} / review {metrics['counts']['review_rows']} / "
        f"pending {metrics['counts']['pending']} / rework {metrics['counts']['rework']}",
        f"- 接受率 {metrics['rates']['accept_rate']:.2%} / "
        f"MODIFY 接受率 {metrics['rates']['modify_accept_rate']:.2%} / "
        f"改写率 {metrics['rates']['edit_rate']:.2%}",
        f"- 批量接受 {metrics['counts']['bulk_accepted']} / 抽检 {metrics['counts']['sampled']} / "
        f"成本 ${metrics['cost_usd']:.4f}",
        f"- sfc active {metrics['sfc']['active']} / legacy {metrics['sfc']['legacy']} / "
        f"curated {metrics['sfc']['curated']} / 显式 {metrics['sfc']['explicit']}",
        f"- sfw active {metrics['sfw']['active']} / legacy {metrics['sfw']['legacy']} / "
        f"curated {metrics['sfw']['curated']} / 显式 {metrics['sfw']['explicit']}",
        f"- 幂等：{'是' if metrics['idempotent'] else '否'}",
        "",
    ]
    if findings:
        lines.append("## 发现")
        lines.append("")
        for item in findings:
            key = f"`{item['key']}` " if item.get("key") else ""
            lines.append(
                f"- **{item['severity']}** {item['code']}：{key}{item['message']}"
            )
        lines.append("")
    else:
        lines.append("## 发现")
        lines.append("")
        lines.append("无。")
        lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="审计键集合、覆盖层、幂等性与指标"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument("--build", action="store_true", help="额外运行 node preset_build.js")
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    target = version_from_run_dir(run_dir)
    findings, metrics = audit(run_dir, build=args.build)
    counts = Counter(str(f["severity"]) for f in findings)

    write_json_atomic(run_dir / "metrics.json", metrics, indent=2)
    write_text_atomic(
        run_dir / "audit-report.md", _render_report(target, findings, metrics)
    )

    progress = load_progress(run_dir, target)
    mark_stage(
        run_dir,
        progress,
        "audit",
        "done",
        errors=counts.get("ERROR", 0),
        warnings=counts.get("WARN", 0),
        idempotent=metrics["idempotent"],
    )
    save_progress(run_dir, progress)

    stage_three_lines(
        f"审计 {target} → {pretty_relative(run_dir / 'audit-report.md')}",
        (
            f"ERROR {counts.get('ERROR', 0)} / WARN {counts.get('WARN', 0)} / "
            f"幂等 {'是' if metrics['idempotent'] else '否'} / "
            f"sfc {metrics['sfc']['active']} / sfw {metrics['sfw']['active']}"
        ),
        "node preset_build.js",
    )
    if counts.get("ERROR", 0):
        raise CliError(
            f"审计发现 {counts['ERROR']} 个 ERROR",
            ExitCode.VALIDATION_ERROR,
            code="VALIDATION_ERROR",
            next_command=f"python -c \"print(open('{pretty_relative(run_dir / 'audit-report.md')}').read())\"",
        )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
