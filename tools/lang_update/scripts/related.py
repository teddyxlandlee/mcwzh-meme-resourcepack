#!/usr/bin/env python3
"""Term/relation graph for cross-family propagation.

The review *family* (``entity``, ``item``, ``subtitles`` ...) is a namespace
bucket, not a semantic unit.  A key like ``entity.minecraft.frostbite`` is
related to ``item.minecraft.frostbite_spawn_egg`` and
``advancements...description`` ("Kill a Frostbite ...") through the **term**
``frostbite`` -- not through the ``entity.`` prefix.

This module builds a deterministic, model-free index over ``main`` + the
current ``review.csv`` and returns related keys with the reasons that linked
them.  It only *suggests* review scope; it never rewrites a value.
"""

from __future__ import annotations

import re
from collections import defaultdict
from pathlib import Path
from typing import Any

from common import (
    family_of,
    load_main,
    read_jsonl,
    read_review,
    split_slug,
)

# Namespace / structural tokens that would match half the pack.
GENERIC_KEY_TOKENS = frozenset(
    {
        "minecraft",
        "block",
        "item",
        "entity",
        "advancement",
        "advancements",
        "argument",
        "biome",
        "chat",
        "command",
        "commands",
        "container",
        "effect",
        "gui",
        "jukebox",
        "key",
        "mco",
        "menu",
        "multiplayer",
        "narration",
        "narrator",
        "options",
        "record",
        "recipe",
        "realms",
        "restrictions",
        "screen",
        "subtitles",
        "tutorial",
        "upgradeworld",
        "description",
        "title",
        "name",
        "text",
        "info",
        "button",
        "label",
        "tooltip",
        "ambient",
        "death",
        "hurt",
        "throw",
        "sound",
        "spawn",
        "egg",
        "converted",
    }
)

STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "been",
        "by",
        "for",
        "from",
        "has",
        "have",
        "in",
        "into",
        "is",
        "it",
        "its",
        "of",
        "on",
        "or",
        "that",
        "the",
        "their",
        "this",
        "to",
        "using",
        "was",
        "were",
        "when",
        "while",
        "with",
        "you",
        "your",
    }
)

GENERIC_EN = STOPWORDS | frozenset(
    {
        "block",
        "item",
        "entity",
        "advancement",
        "description",
        "title",
        "text",
        "button",
        "menu",
        "gui",
        "mco",
        "sound",
        "subtitles",
        "spawn",
        "egg",
        "kill",
        "press",
        "use",
        "click",
        "select",
        "toggle",
        "open",
    }
)

RELATION_LABELS = {
    "value": "值含术语",
    "key_token": "key 词",
    "en_token": "英文词",
    "same_base": "同基名",
    "same_suffix": "同后缀",
    "head_word": "英文首词",
    "neighbor": "证据邻居",
}


def relation_label(reason: str) -> str:
    kind, _, value = reason.partition(":")
    label = RELATION_LABELS.get(kind, kind)
    return f"{label} {value}".strip()


RELATION_WEIGHT = {
    "value": 8,
    "key_token": 6,
    "en_token": 5,
    "same_base": 6,
    "same_suffix": 3,
    "head_word": 4,
    "neighbor": 4,
}


def _tokens(text: str) -> list[str]:
    return [part for part in re.split(r"[._\s]+", (text or "").lower()) if part]


def _en_tokens(text: str) -> list[str]:
    words = re.findall(r"[A-Za-z][A-Za-z'-]*", text or "")
    return [
        word.lower()
        for word in words
        if word.lower() not in GENERIC_EN and len(word) >= 3
    ]


def _head_word(text: str) -> str:
    word = (text or "").strip().split(" ")[0]
    return word.strip("!?,.:;\"'").lower()


def _value_of(entry: dict[str, Any]) -> str:
    return (
        entry.get("current")
        or entry.get("proposed")
        or entry.get("zh_cn")
        or ""
    )


class Corpus:
    """Indexed snapshot of ``main`` + ``review.csv``."""

    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self.entries: dict[str, dict[str, Any]] = {}
        self.token_index: dict[str, set[str]] = defaultdict(set)
        self.en_index: dict[str, set[str]] = defaultdict(set)
        self.base_index: dict[str, set[str]] = defaultdict(set)
        self.suffix_index: dict[tuple[str, str], set[str]] = defaultdict(set)
        self.head_index: dict[tuple[str, str], set[str]] = defaultdict(set)
        self.neighbors: dict[str, list[tuple[str, str]]] = {}
        for entry in entries:
            self.add(entry)

    def add(self, entry: dict[str, Any]) -> None:
        key = str(entry.get("key") or "")
        if not key:
            return
        existing = self.entries.get(key)
        if existing:
            for field, value in entry.items():
                if value not in (None, ""):
                    existing[field] = value
            entry = existing
        else:
            self.entries[key] = entry
        for token in _tokens(key):
            self.token_index[token].add(key)
        for token in _en_tokens(str(entry.get("en_us") or "")):
            self.en_index[token].add(key)
        _prefix, base, suffix = split_slug(key)
        if base:
            self.base_index[base].add(key)
        if suffix:
            self.suffix_index[(str(entry.get("family") or ""), suffix)].add(key)
        head = _head_word(str(entry.get("en_us") or ""))
        if head:
            self.head_index[(str(entry.get("family") or ""), head)].add(key)


def build_corpus(
    run_dir: Path,
    *,
    main: dict[str, str] | None = None,
    rows: list[dict[str, str]] | None = None,
) -> Corpus:
    main = load_main() if main is None else main
    rows = read_review(run_dir / "review.csv") if rows is None else rows
    entries: list[dict[str, Any]] = []
    for key, value in main.items():
        entries.append(
            {
                "key": key,
                "family": family_of(key),
                "en_us": "",
                "zh_cn": "",
                "current": value,
                "proposed": "",
                "status": "",
                "queue": "",
                "decision": "",
                "source": "main",
            }
        )
    for row in rows:
        key = str(row.get("key") or "")
        if not key:
            continue
        entries.append(
            {
                "key": key,
                "family": row.get("family") or family_of(key),
                "en_us": row.get("en_us") or "",
                "zh_cn": row.get("zh_cn") or "",
                "current": main.get(key, ""),
                "proposed": row.get("proposed") or "",
                "status": row.get("status") or "",
                "queue": row.get("queue") or "",
                "decision": row.get("decision") or "",
                "source": "review",
            }
        )
    corpus = Corpus(entries)
    neighbors_path = run_dir / "neighbors.jsonl"
    if neighbors_path.exists():
        for record in read_jsonl(neighbors_path):
            key = str(record.get("key") or "")
            if not key:
                continue
            links: list[tuple[str, str]] = []
            for neighbor in record.get("neighbors") or []:
                neighbor_key = str(neighbor.get("key") or "")
                if neighbor_key:
                    links.append((str(neighbor.get("relation") or "neighbor"), neighbor_key))
            corpus.neighbors[key] = links
    return corpus


def target_terms(corpus: Corpus, key: str) -> set[str]:
    entry = corpus.entries.get(key) or {}
    terms: set[str] = set()
    _prefix, base, _suffix = split_slug(key)
    for token in _tokens(base):
        if token not in GENERIC_KEY_TOKENS and len(token) >= 3:
            terms.add(token)
    last = key.rsplit(".", 1)[-1]
    for token in _tokens(last):
        if token not in GENERIC_KEY_TOKENS and len(token) >= 4:
            terms.add(token)
    terms.update(_en_tokens(str(entry.get("en_us") or "")))
    return terms


def related_for(
    corpus: Corpus,
    key: str,
    *,
    old_term: str = "",
    new_term: str = "",
    limit: int = 12,
) -> list[dict[str, Any]]:
    entry = corpus.entries.get(key) or {}
    terms = target_terms(corpus, key)
    reasons: dict[str, set[str]] = defaultdict(set)
    for term in terms:
        for other in corpus.token_index.get(term, ()):
            reasons[other].add(f"key_token:{term}")
        for other in corpus.en_index.get(term, ()):
            reasons[other].add(f"en_token:{term}")

    if old_term or new_term:
        for other, other_entry in corpus.entries.items():
            value = _value_of(other_entry)
            if old_term and old_term in value:
                reasons[other].add("value:old")
            if new_term and new_term in value:
                reasons[other].add("value:new")

    _prefix, base, suffix = split_slug(key)
    if base:
        for other in corpus.base_index.get(base, ()):
            reasons[other].add("same_base")
    if suffix:
        for other in corpus.suffix_index.get(
            (str(entry.get("family") or ""), suffix), ()
        ):
            reasons[other].add("same_suffix")
    head = _head_word(str(entry.get("en_us") or ""))
    if head:
        for other in corpus.head_index.get(
            (str(entry.get("family") or ""), head), ()
        ):
            reasons[other].add("head_word")
    for relation, other in corpus.neighbors.get(key, ()):
        if other in corpus.entries:
            reasons[other].add(f"neighbor:{relation}")

    results: list[dict[str, Any]] = []
    for other, other_reasons in reasons.items():
        if other == key:
            continue
        other_entry = corpus.entries[other]
        score = sum(
            RELATION_WEIGHT.get(reason.split(":", 1)[0], 1)
            for reason in other_reasons
        )
        results.append(
            {
                "key": other,
                "family": other_entry.get("family") or family_of(other),
                "en_us": other_entry.get("en_us") or "",
                "zh_cn": other_entry.get("zh_cn") or "",
                "current": other_entry.get("current") or "",
                "source": other_entry.get("source") or "main",
                "relations": sorted(other_reasons),
                "relations_text": [
                    relation_label(reason) for reason in sorted(other_reasons)
                ],
                "score": score,
            }
        )
    results.sort(key=lambda item: (-item["score"], item["key"]))
    return results[: max(1, limit)]


def related_keys(
    run_dir: Path,
    key: str,
    *,
    old_term: str = "",
    new_term: str = "",
    limit: int = 12,
) -> list[dict[str, Any]]:
    return related_for(
        build_corpus(run_dir),
        key,
        old_term=old_term,
        new_term=new_term,
        limit=limit,
    )
