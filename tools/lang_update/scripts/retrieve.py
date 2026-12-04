#!/usr/bin/env python3
"""Stage 2: retrieve historical evidence for every new key.

    python scripts/retrieve.py runs/26.4-rc-1

Writes ``neighbors.jsonl`` (one record per ``new`` key) containing:

* ``neighbors``   -- existing keys with en/zh/zh_meme + decision
* ``basename``    -- the base-name key (``calcite`` for ``calcite_slab``)
* ``suffix_rule`` -- the deterministic block-suffix term rule, with support
* ``lexicon``     -- term hits the generator is allowed to cite

This stage is deterministic and has no model dependency.
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from typing import Any

from common import (
    BLOCK_TERM_RULES,
    CliError,
    ExitCode,
    basename_key,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    family_of,
    load_main,
    load_progress,
    mark_stage,
    pretty_relative,
    read_json,
    require_run_dir,
    save_progress,
    split_slug,
    stage_three_lines,
    write_jsonl_atomic,
)

OFFICIAL_TERM_RULES = {
    "_slab": "台阶",
    "_stairs": "楼梯",
    "_shelf": "书架",
    "_button": "按钮",
    "_pressure_plate": "压力板",
    "_trapdoor": "活板门",
    "_shulker_box": "潜影盒",
    "_wall": "墙",
    "_sign": "告示牌",
    "_log": "原木",
    "_wood": "木头",
    "_planks": "木板",
}


def _head_word(en_us: str) -> str:
    word = (en_us or "").strip().split(" ")[0]
    return word.strip("!?,.:;\"'").lower()


def _neighbor(key: str, en_us: dict[str, str], zh_cn: dict[str, str], main: dict[str, str], relation: str) -> dict[str, Any] | None:
    if key not in main or key not in zh_cn:
        return None
    zh_meme = main[key]
    official = zh_cn[key]
    return {
        "key": key,
        "en_us": en_us.get(key, ""),
        "zh_cn": official,
        "zh_meme": zh_meme,
        "decision": "memified" if zh_meme != official else "kept",
        "relation": relation,
    }


def _pick_mixed(candidates: list[dict[str, Any]], limit: int = 8) -> list[dict[str, Any]]:
    """Prefer a mix of memified and kept evidence (deterministic ranking)."""

    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for candidate in candidates:
        key = candidate["key"]
        if key in seen:
            continue
        seen.add(key)
        unique.append(candidate)
    if not unique:
        return []

    memified = [c for c in unique if c["decision"] == "memified"]
    kept = [c for c in unique if c["decision"] == "kept"]
    mixed: list[dict[str, Any]] = []
    while len(mixed) < limit and (memified or kept):
        if memified:
            mixed.append(memified.pop(0))
        if len(mixed) >= limit:
            break
        if kept:
            mixed.append(kept.pop(0))
    return mixed


def build_indexes(
    main: dict[str, str], zh_cn: dict[str, str], en_us: dict[str, str]
) -> dict[str, Any]:
    by_family: dict[str, list[str]] = defaultdict(list)
    by_suffix: dict[tuple[str, str], list[str]] = defaultdict(list)
    by_base: dict[tuple[str, str], list[str]] = defaultdict(list)
    by_head: dict[tuple[str, str], list[str]] = defaultdict(list)
    suffix_support: dict[str, dict[str, int]] = defaultdict(
        lambda: {"total": 0, "memified": 0}
    )

    for key in main:
        if key not in zh_cn:
            continue
        family = family_of(key)
        by_family[family].append(key)
        _, base, suffix = split_slug(key)
        if base:
            by_base[(family, base)].append(key)
        if suffix:
            by_suffix[(family, suffix)].append(key)
            stats = suffix_support[suffix]
            stats["total"] += 1
            if main[key] != zh_cn[key]:
                stats["memified"] += 1
        head = _head_word(en_us.get(key, ""))
        if head:
            by_head[(family, head)].append(key)

    return {
        "by_family": by_family,
        "by_suffix": by_suffix,
        "by_base": by_base,
        "by_head": by_head,
        "suffix_support": suffix_support,
    }


def suffix_rule_for(key: str, zh_cn_value: str, indexes: dict[str, Any]) -> dict[str, Any] | None:
    if not key.startswith("block.minecraft."):
        return None
    _, _, suffix = split_slug(key)
    term = BLOCK_TERM_RULES.get(suffix)
    if not term:
        return None
    support = indexes["suffix_support"].get(suffix, {})
    return {
        "suffix": suffix,
        "official_term": OFFICIAL_TERM_RULES.get(suffix),
        "zh_meme_term": term,
        "value_contains_term": term in zh_cn_value,
        "support": int(support.get("total", 0)),
        "memified": int(support.get("memified", 0)),
    }


def retrieve(
    main: dict[str, str],
    zh_cn: dict[str, str],
    en_us: dict[str, str],
    diff: dict[str, Any],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    indexes = build_indexes(main, zh_cn, en_us)
    by_family = indexes["by_family"]
    by_suffix = indexes["by_suffix"]
    by_base = indexes["by_base"]
    by_head = indexes["by_head"]

    records: list[dict[str, Any]] = []
    stats = Counter()
    for entry in diff.get("new", []):
        key = str(entry["key"])
        family = str(entry.get("family") or family_of(key))
        prefix, base, suffix = split_slug(key)
        candidates: list[dict[str, Any]] = []

        base_key = basename_key(key)
        basename_evidence = None
        if base_key and base_key != key:
            evidence = _neighbor(base_key, en_us, zh_cn, main, "basename")
            if evidence:
                basename_evidence = evidence
                candidates.append(evidence)

        if base:
            for related in by_base.get((family, base), [])[:6]:
                if related == key:
                    continue
                evidence = _neighbor(related, en_us, zh_cn, main, "same_base")
                if evidence:
                    candidates.append(evidence)

        if suffix:
            for related in by_suffix.get((family, suffix), [])[:6]:
                if related == key:
                    continue
                evidence = _neighbor(related, en_us, zh_cn, main, "suffix")
                if evidence:
                    candidates.append(evidence)

        head = _head_word(entry.get("en_us", ""))
        if head:
            for related in by_head.get((family, head), [])[:4]:
                if related == key:
                    continue
                evidence = _neighbor(related, en_us, zh_cn, main, "head_word")
                if evidence:
                    candidates.append(evidence)

        neighbors = _pick_mixed(candidates, 8)

        lexicon: list[dict[str, Any]] = []
        rule = suffix_rule_for(key, str(entry.get("zh_cn", "")), indexes)
        if rule:
            lexicon.append(
                {
                    "en": rule["suffix"].strip("_"),
                    "zh_cn": rule["official_term"],
                    "zh_meme": rule["zh_meme_term"],
                    "count": rule["support"],
                    "memified": rule["memified"],
                }
            )
            stats["suffix_rule"] += 1

        if basename_evidence:
            stats["basename"] += 1
            if basename_evidence["decision"] == "memified":
                stats["basename_memified"] += 1
        if neighbors:
            stats["with_neighbors"] += 1
        if len(neighbors) >= 2:
            stats["evidence_ge_2"] += 1
        if rule and basename_evidence:
            stats["template_ready"] += 1

        records.append(
            {
                "key": key,
                "family": family,
                "en_us": entry.get("en_us", ""),
                "zh_cn": entry.get("zh_cn", ""),
                "origin": entry.get("origin"),
                "action_hint": entry.get("action_hint"),
                "basename": basename_evidence,
                "suffix_rule": rule,
                "lexicon": lexicon,
                "neighbors": neighbors,
                "evidence_keys": [n["key"] for n in neighbors],
            }
        )
        stats["total"] += 1

    return records, dict(stats)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="为 new 桶检索同基名/同后缀/术语证据，写 neighbors.jsonl"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    manifest = read_json(run_dir / "manifest.json", default={}) or {}
    target = str(manifest.get("target") or run_dir.name)
    diff = read_json(run_dir / "diff.json", default=None)
    if not isinstance(diff, dict):
        raise CliError(
            f"缺少 diff.json：{run_dir}",
            ExitCode.ERROR,
            code="RUN_NOT_FOUND",
            next_command=f"python scripts/diff.py runs/{target}",
        )

    vanilla = ensure_vanilla(target, verbose=False)
    main_data = load_main()
    records, stats = retrieve(
        main_data, vanilla["zh_cn"], vanilla["en_us"], diff
    )
    write_jsonl_atomic(run_dir / "neighbors.jsonl", records)

    progress = load_progress(run_dir, target)
    mark_stage(run_dir, progress, "retrieve", "done", stats=stats)
    save_progress(run_dir, progress)

    total = stats.get("total", 0)
    stage_three_lines(
        f"检索证据 {target} → {pretty_relative(run_dir / 'neighbors.jsonl')}",
        (
            f"new {total} / 有邻键 {stats.get('with_neighbors', 0)} / "
            f"证据≥2 {stats.get('evidence_ge_2', 0)} / "
            f"同基名命中 {stats.get('basename', 0)} / "
            f"后缀规则 {stats.get('suffix_rule', 0)}"
        ),
        f"python scripts/generate.py runs/{target}",
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
