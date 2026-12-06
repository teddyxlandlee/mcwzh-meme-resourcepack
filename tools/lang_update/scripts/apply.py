#!/usr/bin/env python3
"""Stage 6: apply ``decisions.json`` to the main file and rebuild overlays.

    python scripts/apply.py runs/26.4-rc-1 --write

``apply`` is a *merge*, not a replace: decisions override the target keys;
101 compatibility keys that exist only in ``zh_meme`` are retained.  The
``lang_sfc`` / ``lang_sfw`` overlays are rebuilt for affected keys and the
existing curated/legacy entries are preserved (reported explicitly).
"""

from __future__ import annotations

import argparse
from collections import Counter
from pathlib import Path
from typing import Any

from common import (
    MAIN_JSON,
    SFC_JSON,
    SFW_JSON,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    load_filters,
    load_main,
    load_progress,
    main_text,
    mapped_value,
    mark_stage,
    now_iso,
    pretty_relative,
    read_json,
    read_review,
    require_run_dir,
    save_progress,
    stage_three_lines,
    validate_version_name,
    version_from_run_dir,
    write_json_atomic,
    write_text_atomic,
)
from glossary import approved_entries, load_glossary, overlay_mapping
from validate import validate_values


def _read_add(path: Path) -> dict[str, str]:
    data = read_json(path, default={}) or {}
    if not isinstance(data, dict):
        raise CliError(
            f"覆盖层不是 JSON 对象：{path}",
            ExitCode.VALIDATION_ERROR,
            code="JSON_INVALID",
        )
    return {str(k): str(v) for k, v in data.items()}


def _decision_value(entry: dict[str, Any]) -> str:
    value = entry.get("value")
    return value if isinstance(value, str) else ""


def _validate_entries(
    decisions: dict[str, Any],
    target_zh: dict[str, str],
    main: dict[str, str],
    *,
    run_dir: Path,
    force: bool,
    en_us: dict[str, str] | None = None,
    glossary_entries: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    entries = decisions.get("entries") or {}
    if not isinstance(entries, dict):
        raise CliError(
            "decisions.json 的 entries 不是对象",
            ExitCode.VALIDATION_ERROR,
            code="JSON_INVALID",
        )

    errors: list[str] = []
    values: list[dict[str, str]] = []
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            errors.append(f"{key}: entry 不是对象")
            continue
        value = _decision_value(entry)
        if not value:
            errors.append(f"{key}: 缺少 value")
            continue
        official = target_zh.get(key)
        source = str(entry.get("source") or "").upper()
        if official is None:
            if key not in main:
                errors.append(f"{key}: 不在目标 zh_cn，也不在 zh_meme（未知键）")
            continue
        if source == "KEEP" and value != official:
            errors.append(f"{key}: KEEP 的值必须等于 zh_cn")
        if source == "MODIFY" and value == official:
            errors.append(f"{key}: MODIFY 的值不能等于 zh_cn（应记为 KEEP）")
        values.append({"key": key, "value": value})

    # 100% coverage of diff.new, except explicitly rejected rows.
    diff = read_json(run_dir / "diff.json", default=None) or {}
    new_keys = {str(e.get("key")) for e in diff.get("new", []) if e.get("key")}
    skipped: set[str] = set()
    if (run_dir / "review.csv").exists():
        for row in read_review(run_dir / "review.csv"):
            if (row.get("decision") or "") == "rejected" or (
                (row.get("status") or "").upper() == "SKIP"
                and (row.get("decision") or "") == "accepted"
            ):
                skipped.add(row["key"])
    missing = sorted(new_keys - set(entries) - skipped)
    if missing:
        errors.append(
            f"new 桶有 {len(missing)} 个键没有 decisions（示例：{missing[:5]}）"
        )

    findings = validate_values(
        values,
        target_zh,
        main,
        known_keys=set(main) | set(target_zh),
        en_us=en_us,
        glossary_entries=glossary_entries,
    )
    validation_errors = [f for f in findings if f.get("severity") == "ERROR"]
    for finding in validation_errors:
        errors.append(
            f"{finding['key']}: {finding['code']} {finding['message']}"
        )

    if errors and not force:
        raise CliError(
            f"decisions 校验失败（{len(errors)} 个问题）",
            ExitCode.VALIDATION_ERROR,
            code="VALIDATION_ERROR",
            detail="\n".join(errors[:12]),
            next_command=(
                f"python scripts/review.py list --pending-only  # 修正后重跑；"
                f"确需强写加 --force"
            ),
        )
    return {
        "errors": errors,
        "findings": findings,
        "missing": missing,
        "rejected": sorted(skipped),
        "skipped": sorted(skipped),
        "by_source": Counter(
            str((entry or {}).get("source") or "") for entry in entries.values()
        ),
    }


def _rebuild_overlay(
    layer: str,
    *,
    new_main: dict[str, str],
    old_main: dict[str, str],
    decisions: dict[str, Any],
    filters: dict[str, dict[str, str]],
    existing: dict[str, str],
    changed_keys: set[str],
    cleanup_legacy: bool,
    glossary_map: dict[str, str] | None = None,
) -> tuple[dict[str, str], dict[str, Any]]:
    overlay_key = f"{layer}_value"
    mapping = filters.get(layer, {})
    result = dict(existing)
    stats = {
        "added": 0,
        "updated": 0,
        "removed": 0,
        "kept_curated": 0,
        "legacy_preserved": 0,
        "explicit": 0,
        "recomputed": 0,
        "conflicts": [],
    }

    entries = decisions.get("entries") or {}
    for key in sorted(set(entries) | changed_keys):
        if key not in new_main:
            continue
        entry = entries.get(key) or {}
        main_value = new_main[key]
        explicit = entry.get(overlay_key)
        explicit = explicit if isinstance(explicit, str) else ""
        before = result.get(key)
        target: str | None
        if explicit:
            stats["explicit"] += 1
            target = explicit if explicit != main_value else None
        elif key in changed_keys:
            # Glossary variants (sfc -> sfw fallback) apply before the generic
            # word filters, so a pinned term wins over the blind mapping.
            derived = mapped_value(main_value, glossary_map or {})
            derived = mapped_value(derived, mapping)
            target = derived if derived != main_value else None
            if key in existing and existing[key] != main_value:
                # Existing overlay was curated for the old value; it is stale.
                stats["recomputed"] += 1
        else:
            # Untouched key: preserve curated/active entry byte-for-byte.
            if before is not None and before != main_value:
                stats["kept_curated"] += 1
            continue

        if target is None:
            if before is not None:
                result.pop(key, None)
                stats["removed"] += 1
        else:
            if before is None:
                stats["added"] += 1
            elif before != target:
                stats["updated"] += 1
            result[key] = target

    # Untouched active entries are preserved byte-for-byte; count the curated
    # ones so the report is honest about what was not mechanically derived.
    touched = set(entries) | set(changed_keys)
    for key, before in existing.items():
        if key in new_main and key not in touched and before != new_main[key]:
            stats["kept_curated"] += 1

    # Existing entries whose key is no longer in main are legacy compatibility
    # keys; keep them unless cleanup was explicitly requested.
    for key in list(result):
        if key in new_main:
            continue
        if cleanup_legacy:
            result.pop(key, None)
            stats["removed"] += 1
        else:
            stats["legacy_preserved"] += 1

    # Drop redundant entries only for keys this run actually recomputed; do
    # not clean up untouched curated entries.
    for key in touched:
        if key in new_main and key in result and result[key] == new_main[key]:
            result.pop(key, None)
            stats["removed"] += 1

    return {key: result[key] for key in sorted(result)}, stats


def _render_report(
    *,
    target: str,
    decisions: dict[str, Any],
    old_main: dict[str, str],
    new_main: dict[str, str],
    target_zh: dict[str, str],
    changed_keys: set[str],
    sfc_stats: dict[str, Any],
    sfw_stats: dict[str, Any],
    sfc_count: int,
    sfw_count: int,
    validation: dict[str, Any],
    validation_errors: list[str],
    wrote: bool,
) -> str:
    added = sum(1 for key in changed_keys if key not in old_main)
    updated = sum(1 for key in changed_keys if key in old_main)
    removed = sorted(set(new_main) - set(target_zh))
    lines = [
        f"# apply 报告：{target}",
        "",
        f"> 生成于 {now_iso()}；decisions 条目 {len(decisions.get('entries') or {})}。",
        "",
        "## 主文件",
        "",
        f"- 新增 {added} / 更新 {updated} / 未变 {len(set(new_main) - changed_keys)}",
        f"- 兼容保留（zh_meme 有、目标 zh_cn 没有）{len(removed)} 条",
        f"- 写入：{'是' if wrote else '否（dry-run）'}",
        "",
        "## lang_sfc/add.json",
        "",
        f"- active {sfc_count}；"
        f"新增 {sfc_stats.get('added', 0)} / 更新 {sfc_stats.get('updated', 0)} / "
        f"移除 {sfc_stats.get('removed', 0)}",
        f"- 保留 curated {sfc_stats.get('kept_curated', 0)} / "
        f"legacy {sfc_stats.get('legacy_preserved', 0)} / "
        f"显式覆盖 {sfc_stats.get('explicit', 0)}",
        "",
        "## lang_sfw/add.json",
        "",
        f"- active {sfw_count}；"
        f"新增 {sfw_stats.get('added', 0)} / 更新 {sfw_stats.get('updated', 0)} / "
        f"移除 {sfw_stats.get('removed', 0)}",
        f"- 保留 curated {sfw_stats.get('kept_curated', 0)} / "
        f"legacy {sfw_stats.get('legacy_preserved', 0)} / "
        f"显式覆盖 {sfw_stats.get('explicit', 0)}",
        "",
        "## 校验",
        "",
        f"- ERROR {validation.get('errors', 0)} / WARN {validation.get('warnings', 0)} / "
        f"INFO {validation.get('infos', 0)}",
    ]
    if validation_errors:
        lines.append("")
        lines.append("### 错误")
        for item in validation_errors[:20]:
            lines.append(f"- {item}")
    if removed:
        lines.append("")
        lines.append("## 兼容键（默认保留）")
        lines.append("")
        lines.append(
            "、".join(f"`{key}`" for key in removed[:20])
            + (f" 等 {len(removed)} 条" if len(removed) > 20 else "")
        )
    lines.append("")
    return "\n".join(lines)


def apply(
    run_dir: Path,
    *,
    write: bool,
    cleanup_legacy: bool,
    force: bool,
    write_report: bool = True,
) -> dict[str, Any]:
    decisions = read_json(run_dir / "decisions.json", default=None)
    if not isinstance(decisions, dict):
        raise CliError(
            f"缺少 decisions.json：{run_dir}",
            ExitCode.ERROR,
            code="RUN_NOT_FOUND",
            next_command=f"python scripts/finalize_review.py runs/{run_dir.name}",
        )
    target = version_from_run_dir(run_dir)
    if (run_dir / "review.csv").exists():
        pending = [
            row
            for row in read_review(run_dir / "review.csv")
            if (row.get("decision") or "pending") in {"pending", "rework"}
        ]
        if pending:
            raise CliError(
                f"review.csv 还有 {len(pending)} 条 pending/rework；不能 apply",
                ExitCode.PENDING_REVIEW,
                code="PENDING_REVIEW",
                detail="示例：" + ", ".join(row["key"] for row in pending[:5]),
                next_command="python scripts/review.py status",
            )
    vanilla = ensure_vanilla(target, verbose=False)
    zh_cn = vanilla["zh_cn"]
    en_us = vanilla.get("en_us") or {}
    old_main = load_main()
    glossary_entries = approved_entries(load_glossary())
    validation = _validate_entries(
        decisions,
        zh_cn,
        old_main,
        run_dir=run_dir,
        force=force,
        en_us=en_us,
        glossary_entries=glossary_entries,
    )

    new_main = dict(old_main)
    changed_keys: set[str] = set()
    for key, entry in (decisions.get("entries") or {}).items():
        value = _decision_value(entry)
        if old_main.get(key) != value:
            changed_keys.add(key)
        new_main[key] = value

    filters = load_filters()
    existing_sfc = _read_add(SFC_JSON)
    existing_sfw = _read_add(SFW_JSON)
    new_sfc, sfc_stats = _rebuild_overlay(
        "sfc",
        new_main=new_main,
        old_main=old_main,
        decisions=decisions,
        filters=filters,
        existing=existing_sfc,
        changed_keys=changed_keys,
        cleanup_legacy=cleanup_legacy,
        glossary_map=overlay_mapping(glossary_entries, "sfc"),
    )
    new_sfw, sfw_stats = _rebuild_overlay(
        "sfw",
        new_main=new_main,
        old_main=old_main,
        decisions=decisions,
        filters=filters,
        existing=existing_sfw,
        changed_keys=changed_keys,
        cleanup_legacy=cleanup_legacy,
        glossary_map=overlay_mapping(glossary_entries, "sfw"),
    )

    main_changed = new_main != old_main
    sfc_changed = new_sfc != existing_sfc
    sfw_changed = new_sfw != existing_sfw

    from validate import summarize, validate_values as _validate_values

    findings = validation.get("findings") or []
    vsummary = summarize(findings)

    if write:
        if main_changed:
            write_text_atomic(MAIN_JSON, main_text(new_main))
        if sfc_changed:
            write_json_atomic(SFC_JSON, new_sfc, indent=4, sort_keys=True)
        if sfw_changed:
            write_json_atomic(SFW_JSON, new_sfw, indent=4, sort_keys=True)

    report = _render_report(
        target=target,
        decisions=decisions,
        old_main=old_main,
        new_main=new_main,
        target_zh=zh_cn,
        changed_keys=changed_keys,
        sfc_stats=sfc_stats,
        sfw_stats=sfw_stats,
        sfc_count=len(new_sfc),
        sfw_count=len(new_sfw),
        validation=vsummary,
        validation_errors=[
            f"{finding.get('key')}: {finding.get('code')} {finding.get('message')}"
            for finding in findings
            if finding.get("severity") == "ERROR"
        ],
        wrote=write,
    )
    if write_report:
        write_text_atomic(run_dir / "apply-report.md", report)

    return {
        "write": write,
        "main_changed": main_changed,
        "sfc_changed": sfc_changed,
        "sfw_changed": sfw_changed,
        "changed_keys": len(changed_keys),
        "added": sum(1 for key in changed_keys if key not in old_main),
        "updated": sum(1 for key in changed_keys if key in old_main),
        "legacy": len(set(new_main) - set(zh_cn)),
        "sfc": sfc_stats,
        "sfw": sfw_stats,
        "validation": vsummary,
        "entries": len(decisions.get("entries") or {}),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="只读 decisions.json，写主文件 + 重建 lang_sfc/lang_sfw"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument("--write", action="store_true", help="真正写盘（默认 dry-run）")
    parser.add_argument(
        "--cleanup-legacy",
        action="store_true",
        help="删除 add.json 中主文件已不存在的旧兼容键（默认保留）",
    )
    parser.add_argument("--force", action="store_true", help="校验 ERROR 也继续写")
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    stats = apply(
        run_dir,
        write=args.write,
        cleanup_legacy=args.cleanup_legacy,
        force=args.force,
    )

    target = version_from_run_dir(run_dir)
    progress = load_progress(run_dir, target)
    mark_stage(
        run_dir,
        progress,
        "apply",
        "done" if args.write else "skipped",
        write=args.write,
        changed_keys=stats["changed_keys"],
        main_changed=stats["main_changed"],
        sfc_changed=stats["sfc_changed"],
        sfw_changed=stats["sfw_changed"],
    )
    save_progress(run_dir, progress)

    stage_three_lines(
        (
            f"{'应用' if args.write else '预估'} {target} → "
            f"{pretty_relative(run_dir / 'apply-report.md')}"
        ),
        (
            f"主文件 +{stats['added']} ~{stats['updated']} / 兼容保留 {stats['legacy']}；"
            f"sfc +{stats['sfc']['added']} ~{stats['sfc']['updated']}；"
            f"sfw +{stats['sfw']['added']} ~{stats['sfw']['updated']}；"
            f"ERROR {stats['validation']['errors']}"
        ),
        (
            f"python scripts/audit.py runs/{target}"
            if args.write
            else f"python scripts/apply.py runs/{target} --write"
        ),
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
