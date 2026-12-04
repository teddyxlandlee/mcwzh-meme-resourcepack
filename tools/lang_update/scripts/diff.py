#!/usr/bin/env python3
"""Stage 1: compute the five difference buckets.

    python scripts/diff.py runs/26.4-rc-1 [--require-base]

Reads the frozen vanilla caches and the current ``zh_meme.json``; never writes
language data.  ``changed_zh`` is only claimed when a *pinned* base
``zh_cn`` snapshot exists (see docs/FRAMEWORK.md §2.3).
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

from common import (
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    family_of,
    load_main,
    load_progress,
    mark_stage,
    now_iso,
    pinned_base_zh_cn,
    pretty_relative,
    read_json,
    require_run_dir,
    run_dir_for,
    save_progress,
    stage_three_lines,
    ensure_vanilla,
    write_json_atomic,
)

MEMIFY_FAMILIES = {
    "block",
    "item",
    "subtitles",
    "advancements",
    "death",
    "effect",
    "enchantment",
    "biome",
    "potion",
}

REVIEW_FAMILIES = {
    "entity",
    "mco",
    "narration",
    "commands",
    "options",
    "gui",
    "multiplayer",
    "chat",
    "disconnect",
    "connect",
}


def classify_origin(en_in_base: bool | None, zh_in_base: bool | None) -> str:
    if en_in_base is None:
        return "unknown"
    if en_in_base is False and zh_in_base is None:
        return "new_en_unknown_zh"
    if zh_in_base is None:
        return "unknown"
    if en_in_base and zh_in_base:
        return "missed"
    if not en_in_base and zh_in_base:
        return "translation_ahead"
    if not en_in_base and not zh_in_base:
        return "new"
    return "unknown"


def action_hint(key: str, zh_cn: str, family: str) -> str:
    if "%" in zh_cn or "§" in zh_cn or "\n" in zh_cn:
        return "REVIEW"
    if family in REVIEW_FAMILIES:
        return "REVIEW"
    if family in MEMIFY_FAMILIES:
        return "MODIFY"
    return "REVIEW"


def compute_diff(
    target: str,
    main: dict[str, str],
    target_en: dict[str, str],
    target_zh: dict[str, str],
    base_en: dict[str, str] | None,
    base_zh: dict[str, str] | None,
    *,
    base: str | None = None,
) -> dict[str, Any]:
    """Pure diff computation (shared by ``diff.py`` and ``run.py``)."""

    main_keys = set(main)
    target_zh_keys = set(target_zh)
    target_en_keys = set(target_en)

    new_keys = sorted(target_zh_keys - main_keys)
    new: list[dict[str, Any]] = []
    for key in new_keys:
        zh_cn = target_zh[key]
        en_us = target_en.get(key, "")
        en_in_base = (key in base_en) if base_en is not None else None
        zh_in_base = (key in base_zh) if base_zh is not None else None
        family = family_of(key)
        new.append(
            {
                "key": key,
                "en_us": en_us,
                "zh_cn": zh_cn,
                "en_in_base": en_in_base,
                "zh_in_base": zh_in_base,
                "origin": classify_origin(en_in_base, zh_in_base),
                "family": family,
                "action_hint": action_hint(key, zh_cn, family),
            }
        )

    changed_zh_status = "known" if base_zh is not None else "unknown"
    changed_zh: list[dict[str, Any]] = []
    if base_zh is not None:
        for key in sorted(set(base_zh) & target_zh_keys):
            old = base_zh[key]
            new_value = target_zh[key]
            if old == new_value:
                continue
            changed_zh.append(
                {
                    "key": key,
                    "old_zh_cn": old,
                    "zh_cn": new_value,
                    "zh_meme": main.get(key),
                    "family": family_of(key),
                }
            )

    changed_en: list[dict[str, Any]] = []
    if base_en is not None:
        for key in sorted(set(base_en) & target_en_keys):
            old = base_en[key]
            new_value = target_en[key]
            if old == new_value:
                continue
            changed_en.append(
                {
                    "key": key,
                    "old_en_us": old,
                    "en_us": new_value,
                    "zh_cn": target_zh.get(key),
                    "zh_meme": main.get(key),
                    "family": family_of(key),
                }
            )

    removed: list[dict[str, Any]] = []
    for key in sorted(main_keys - target_zh_keys):
        removed.append(
            {
                "key": key,
                "zh_meme": main[key],
                "compat": "retain",
                "family": family_of(key),
            }
        )

    en_only: list[dict[str, Any]] = []
    for key in sorted(target_en_keys - target_zh_keys):
        en_only.append(
            {
                "key": key,
                "en_us": target_en.get(key, ""),
                "action": "skip",
                "family": family_of(key),
            }
        )

    readded: list[dict[str, Any]] = []
    if base_zh is not None:
        # Keys retained in zh_meme that are absent from the pinned base but
        # present again in the target: previously-removed compatibility keys
        # that came back.
        for key in sorted((main_keys & target_zh_keys) - set(base_zh)):
            readded.append(
                {
                    "key": key,
                    "zh_meme": main[key],
                    "zh_cn": target_zh[key],
                    "family": family_of(key),
                }
            )

    return {
        "schema": 1,
        "target": target,
        "base": base,
        "generated_at": now_iso(),
        "base_snapshot": {
            "zh_cn_sha1": None,
            "pinned": base_zh is not None,
            "keys": len(base_zh) if base_zh is not None else None,
        },
        "changed_zh_status": changed_zh_status,
        "new": new,
        "changed_zh": changed_zh,
        "changed_en": changed_en,
        "removed": removed,
        "en_only": en_only,
        "readded": readded,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="计算 new / changed_zh / changed_en / removed / en_only 五类差异"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument(
        "--require-base",
        action="store_true",
        help="没有 pinned base zh_cn 快照时返回退出码 7（默认只标记 unknown）",
    )
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    manifest = read_json(run_dir / "manifest.json", default={}) or {}
    target = str(manifest.get("target") or run_dir.name)
    base = manifest.get("base")

    target_vanilla = ensure_vanilla(target, verbose=False)
    base_en = None
    if base:
        base_en = ensure_vanilla(str(base), verbose=False)["en_us"]

    base_zh, base_zh_path = (None, None)
    if base:
        base_zh, base_zh_path = pinned_base_zh_cn(str(base))

    if args.require_base and base_zh is None:
        raise CliError(
            f"缺少 base zh_cn 快照（{base}），changed_zh 只能为 unknown",
            ExitCode.NO_BASE_SNAPSHOT,
            code="NO_BASE_SNAPSHOT",
            detail=(
                f"把 base 版本发布时的 zh_cn 归档到 "
                f"data/{base}/zh_cn.json；不要现抓旧版本当历史"
            ),
            next_command=f"python scripts/diff.py runs/{target}",
        )

    main_data = load_main()
    diff = compute_diff(
        target,
        main_data,
        target_vanilla["en_us"],
        target_vanilla["zh_cn"],
        base_en,
        base_zh,
        base=base,
    )
    if base_zh_path is not None:
        from common import sha1_file

        diff["base_snapshot"]["zh_cn_sha1"] = sha1_file(base_zh_path)
        diff["base_snapshot"]["path"] = pretty_relative(base_zh_path)

    write_json_atomic(run_dir / "diff.json", diff, indent=2)

    counts = {
        "new": len(diff["new"]),
        "changed_zh": len(diff["changed_zh"]) if base_zh is not None else None,
        "changed_zh_status": diff["changed_zh_status"],
        "changed_en": len(diff["changed_en"]),
        "removed": len(diff["removed"]),
        "en_only": len(diff["en_only"]),
    }
    manifest["counts"] = counts
    manifest["updated_at"] = now_iso()
    write_json_atomic(run_dir / "manifest.json", manifest, indent=2)

    progress = load_progress(run_dir, target)
    mark_stage(run_dir, progress, "diff", "done", counts=counts)
    save_progress(run_dir, progress)

    changed_zh_text = (
        str(counts["changed_zh"]) if counts["changed_zh"] is not None else "unknown"
    )
    stage_three_lines(
        f"计算五类差异 {target} → {pretty_relative(run_dir / 'diff.json')}",
        (
            f"new {counts['new']} / changed_zh {changed_zh_text} / "
            f"changed_en {counts['changed_en']} / removed {counts['removed']} / "
            f"en_only {counts['en_only']}"
        ),
        f"python scripts/retrieve.py runs/{target}",
    )
    if base_zh is None:
        print(
            "  注意：没有 pinned base zh_cn 快照，changed_zh 标 unknown（不是 0）",
            file=sys.stderr,
        )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
