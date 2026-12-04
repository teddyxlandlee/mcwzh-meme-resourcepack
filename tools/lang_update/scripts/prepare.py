#!/usr/bin/env python3
"""Stage 0: freeze inputs and build the vanilla corpus cache.

    python scripts/prepare.py 26.4-rc-1 [--base 26.3] [--force]

Writes ``runs/<version>/manifest.json`` and per-version vanilla JSON caches
under ``cache/vanilla/``.  It never touches ``zh_meme.json``.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from common import (
    CANDIDATE_STATUSES,
    DEFAULT_MODELS,
    DATA_DIR,
    PROMPT_VERSION,
    SCHEMA,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    git_head,
    load_progress,
    mark_stage,
    now_iso,
    pinned_base_zh_cn,
    pretty_relative,
    previous_release,
    reset_stages_from,
    run_dir_for,
    save_progress,
    stage_three_lines,
    validate_version_name,
    version_entry,
    write_json_atomic,
    read_json,
    sha1_file,
)


def build_manifest(
    target: str,
    base: str | None,
    target_vanilla: dict,
    base_vanilla: dict | None,
    base_snapshot: dict | None,
    base_snapshot_path: Path | None,
    *,
    previous: dict | None = None,
) -> dict:
    base_meta = (base_vanilla or {}).get("meta") or {}
    target_meta = target_vanilla.get("meta") or {}
    target_asset = target_vanilla.get("asset_index") or target_meta.get("asset_index") or {}
    base_asset = (base_vanilla or {}).get("asset_index") or base_meta.get("asset_index") or {}

    counts = {
        "new": None,
        "changed_zh": None,
        "changed_zh_status": (
            "unknown_no_base_snapshot"
            if base_snapshot is None
            else "pending_diff"
        ),
        "changed_en": None,
        "removed": None,
        "en_only": None,
    }
    if previous and previous.get("target") == target and previous.get("base") == base:
        # Preserve diff counts across a resume when the inputs did not change.
        old_counts = previous.get("counts") or {}
        if isinstance(old_counts, dict):
            counts.update(old_counts)

    return {
        "schema": SCHEMA,
        "target": target,
        "base": base,
        "base_commit": git_head(),
        "created_at": (previous or {}).get("created_at") or now_iso(),
        "updated_at": now_iso(),
        "vanilla": {
            "en_us_sha1": target_vanilla.get("en_us_sha1"),
            "zh_cn_sha1": target_vanilla.get("zh_cn_sha1"),
            "client_sha1": target_vanilla.get("client_sha1"),
            "asset_index": {
                "id": target_asset.get("id"),
                "sha1": target_asset.get("sha1"),
                "base_id": base_asset.get("id"),
                "base_sha1": base_asset.get("sha1"),
            },
            "base_en_us_sha1": (base_vanilla or {}).get("en_us_sha1"),
            "base_zh_cn_sha1": (base_vanilla or {}).get("zh_cn_sha1"),
            "base_client_sha1": (base_vanilla or {}).get("client_sha1"),
        },
        "base_zh_cn_sha1": (
            sha1_file(base_snapshot_path) if base_snapshot_path else None
        ),
        "base_zh_cn_snapshot": {
            "pinned": base_snapshot is not None,
            "path": pretty_relative(base_snapshot_path) if base_snapshot_path else None,
            "keys": len(base_snapshot) if base_snapshot is not None else None,
        },
        "counts": counts,
        "models": DEFAULT_MODELS,
        "prompt_version": PROMPT_VERSION,
        "tool_versions": {
            "prepare": "1",
            "diff": "1",
            "retrieve": "1",
            "generate": "1",
            "validate": "1",
            "review": "1",
            "finalize_review": "1",
            "apply": "1",
            "audit": "1",
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="冻结目标版本输入，构建原版语言缓存与 manifest.json"
    )
    parser.add_argument("version", help="目标 Minecraft 版本，例如 26.4-rc-1")
    parser.add_argument(
        "--base",
        default=None,
        help="基线版本（默认取目标版本之前最近的 release，例如 26.3）",
    )
    parser.add_argument(
        "--no-base",
        action="store_true",
        help="不抓取基线 en_us；此时 diff 无法判断 en_in_base",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="忽略 vanilla 缓存，重新抓取",
    )
    args = parser.parse_args()

    ensure_tool_dependencies()
    target = validate_version_name(args.version)
    version_entry(target)  # validates early with a friendly VERSION_NOT_FOUND

    run_dir = run_dir_for(target)
    run_dir.mkdir(parents=True, exist_ok=True)

    base: str | None
    if args.no_base:
        base = None
    elif args.base:
        base = validate_version_name(args.base)
        if base == target:
            raise CliError(
                "--base 不能与目标版本相同",
                ExitCode.ERROR,
                next_command=f"python scripts/prepare.py {target} --base <older-release>",
            )
        version_entry(base)
    else:
        base = previous_release(target)
        if base:
            print(f"  基线版本（自动）：{base}")
        else:
            print("  未找到基线 release，base 记为 null（en_in_base 只能 unknown）")

    base_snapshot, base_snapshot_path = (None, None)
    if base:
        base_snapshot, base_snapshot_path = pinned_base_zh_cn(base)
        if base_snapshot is None:
            print(
                f"  注意：data/{base}/zh_cn.json 不存在；changed_zh 只能标 unknown"
            )
        else:
            print(
                f"  base 快照命中：{pretty_relative(base_snapshot_path)} "
                f"（{len(base_snapshot)} 键）"
            )

    print(f"  准备 {target} …")
    target_vanilla = ensure_vanilla(target, refresh=args.force)
    base_vanilla = (
        ensure_vanilla(base, refresh=args.force) if base is not None else None
    )

    previous = read_json(run_dir / "manifest.json", default=None)
    manifest = build_manifest(
        target,
        base,
        target_vanilla,
        base_vanilla,
        base_snapshot,
        base_snapshot_path,
        previous=previous,
    )

    inputs_changed = bool(
        previous
        and (
            previous.get("target") != target
            or previous.get("base") != base
            or (previous.get("vanilla") or {}).get("en_us_sha1")
            != manifest["vanilla"]["en_us_sha1"]
            or (previous.get("vanilla") or {}).get("zh_cn_sha1")
            != manifest["vanilla"]["zh_cn_sha1"]
            or (previous.get("base_zh_cn_sha1") or None)
            != (manifest.get("base_zh_cn_sha1") or None)
        )
    )
    write_json_atomic(run_dir / "manifest.json", manifest, indent=2)

    progress = load_progress(run_dir, target)
    if inputs_changed:
        print("  输入哈希变化：invalidate diff 及之后阶段")
        reset_stages_from(progress, "diff")
    mark_stage(run_dir, progress, "prepare", "done", version=target, base=base)
    save_progress(run_dir, progress)

    stage_three_lines(
        f"冻结输入 {target}（base={base or 'none'}）→ {pretty_relative(run_dir / 'manifest.json')}",
        (
            f"en_us {len(target_vanilla['en_us'])} 键 / "
            f"zh_cn {len(target_vanilla['zh_cn'])} 键 / "
            f"base zh_cn 快照 {'pinned' if base_snapshot is not None else 'unknown'}"
        ),
        f"python scripts/diff.py runs/{target}",
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
