#!/usr/bin/env python3
"""Project glossary: one canonical rendering per term.

The glossary is the *only* place where a term like ``Packed Ice`` is allowed
to be pinned to a project-wide Chinese rendering (``商 品 冰``).  It is used
in three places:

* ``generate`` cherry-picks the entries relevant to a batch and hands them to
  the model, so a fresh candidate starts from the project's terminology;
* ``validate`` / ``apply`` treat approved entries as hard constraints and flag
  values that contain the English term but drop the pinned rendering;
* the review sheet can search/replace against the current version and write
  new entries back as *drafts*, which a human later approves.

Entry shape (``glossary.json``)::

    {
      "id": "packed-ice",
      "en_us": "Packed Ice",
      "aliases": ["Packed Ice"],
      "zh_cn": "浮冰",
      "zh_meme": "商 品 冰",
      "sfw": null,
      "sfc": null,
      "notes": "全项目统一",
      "severity": "error",     # error | warn | info
      "status": "approved",    # draft | approved | deprecated
      "match": "word",         # word | substring
      ...
    }

``sfw`` / ``sfc`` are the safe-for-work / strict-censorship renderings used
when the overlays are derived.  Fallback chain: ``sfc`` -> ``sfw`` ->
``zh_meme`` (i.e. no replacement when no variant is provided).

``severity`` is what ``validate`` reports when a value violates the entry:
``error`` blocks apply, ``warn``/``info`` only surface in reports.  Approved
entries default to ``error`` because approving a term is a decision that the
term must be used.
"""

from __future__ import annotations

import argparse
import json
import os
import re
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from common import (
    GLOSSARY_JSON,
    CliError,
    ExitCode,
    TOOL_DIR,
    cached_vanilla,
    cli,
    ensure_tool_dependencies,
    load_main,
    now_iso,
    pretty_relative,
    read_json,
    read_review,
    resolve_run_dir,
    sha1_text,
    write_json_atomic,
)

GLOSSARY_SCHEMA = 1

GLOSSARY_STATUSES = ("draft", "approved", "deprecated")
GLOSSARY_SEVERITIES = ("error", "warn", "info")
GLOSSARY_MATCHES = ("word", "substring")

_ASCII_WORD = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 '._-]*$")


# ---------------------------------------------------------------------------
# Loading / normalisation
# ---------------------------------------------------------------------------

def _as_text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def empty_glossary() -> dict[str, Any]:
    return {"schema": GLOSSARY_SCHEMA, "updated_at": now_iso(), "entries": []}


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return slug or "term"


def make_id(en_us: str, taken: Iterable[str] = ()) -> str:
    taken = set(taken)
    base = slugify(en_us)
    if base not in taken:
        return base
    index = 2
    while f"{base}-{index}" in taken:
        index += 1
    return f"{base}-{index}"


def key_form(term: str) -> str:
    """``Packed Ice`` -> ``packed_ice`` (the form used in translation keys)."""

    return re.sub(r"[^a-z0-9]+", "_", (term or "").lower()).strip("_")


def normalize_entry(
    raw: Mapping[str, Any],
    *,
    status: str | None = None,
    source: str | None = None,
    by: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Return a normalised entry; raise ``ValueError`` on an unusable one."""

    if not isinstance(raw, Mapping):
        raise ValueError("术语条目必须是对象")
    stamp = now or now_iso()
    en_us = _as_text(raw.get("en_us"))
    zh_cn = _as_text(raw.get("zh_cn"))
    zh_meme = _as_text(raw.get("zh_meme"))
    if not en_us:
        raise ValueError("术语条目缺少 en_us")
    if not zh_meme:
        raise ValueError(f"术语 {en_us} 缺少 zh_meme")
    entry_status = _as_text(status or raw.get("status") or "draft").lower()
    if entry_status not in GLOSSARY_STATUSES:
        raise ValueError(f"未知 status：{entry_status}")
    severity = _as_text(raw.get("severity") or "error").lower()
    if severity not in GLOSSARY_SEVERITIES:
        raise ValueError(f"未知 severity：{severity}")
    match = _as_text(raw.get("match") or "word").lower()
    if match not in GLOSSARY_MATCHES:
        raise ValueError(f"未知 match：{match}")
    aliases_raw = raw.get("aliases")
    if isinstance(aliases_raw, str):
        aliases = [part.strip() for part in aliases_raw.split(",") if part.strip()]
    elif isinstance(aliases_raw, (list, tuple)):
        aliases = [str(part).strip() for part in aliases_raw if str(part).strip()]
    else:
        aliases = []
    if en_us not in aliases:
        aliases = [en_us, *aliases]
    tags_raw = raw.get("tags")
    tags = [str(tag).strip() for tag in tags_raw] if isinstance(tags_raw, list) else []

    def optional_text(name: str) -> str | None:
        value = _as_text(raw.get(name))
        return value or None

    return {
        "id": _as_text(raw.get("id")) or make_id(en_us),
        "en_us": en_us,
        "aliases": aliases,
        "zh_cn": zh_cn,
        "zh_meme": zh_meme,
        "sfw": optional_text("sfw"),
        "sfc": optional_text("sfc"),
        "notes": _as_text(raw.get("notes")),
        "severity": severity,
        "status": entry_status,
        "match": match,
        "tags": tags,
        "source": _as_text(source or raw.get("source") or "manual"),
        "created_by": _as_text(raw.get("created_by") or by or "human"),
        "created_at": _as_text(raw.get("created_at")) or stamp,
        "updated_at": _as_text(raw.get("updated_at")) or stamp,
    }


def glossary_path(path: str | Path | None = None) -> Path:
    if path:
        return Path(path)
    override = os.environ.get("LANG_UPDATE_GLOSSARY")
    return Path(override) if override else GLOSSARY_JSON


def load_glossary(path: str | Path | None = None) -> dict[str, Any]:
    target = glossary_path(path)
    data = read_json(target, default=None)
    if data is None:
        return empty_glossary()
    if not isinstance(data, dict):
        raise CliError(
            f"术语表不是 JSON 对象：{pretty_relative(target)}",
            ExitCode.VALIDATION_ERROR,
            code="GLOSSARY_INVALID",
            next_command="python scripts/glossary.py list",
        )
    entries: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw in data.get("entries") or []:
        try:
            entry = normalize_entry(raw)
        except ValueError as exc:
            raise CliError(
                f"术语表条目不合法：{exc}",
                ExitCode.VALIDATION_ERROR,
                code="GLOSSARY_INVALID",
                next_command="python scripts/glossary.py list --json",
            ) from exc
        if entry["id"] in seen_ids:
            raise CliError(
                f"术语表 id 重复：{entry['id']}",
                ExitCode.VALIDATION_ERROR,
                code="GLOSSARY_INVALID",
            )
        seen_ids.add(entry["id"])
        entries.append(entry)
    return {
        "schema": int(data.get("schema") or GLOSSARY_SCHEMA),
        "updated_at": _as_text(data.get("updated_at")) or now_iso(),
        "entries": entries,
    }


def save_glossary(data: Mapping[str, Any], path: str | Path | None = None) -> Path:
    target = glossary_path(path)
    payload = {
        "schema": int(data.get("schema") or GLOSSARY_SCHEMA),
        "updated_at": now_iso(),
        "entries": list(data.get("entries") or []),
    }
    write_json_atomic(target, payload, indent=2)
    return target


def approved_entries(data: Mapping[str, Any] | Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    entries = data.get("entries") if isinstance(data, Mapping) else data
    return [
        dict(entry)
        for entry in entries or []
        if str(entry.get("status") or "").lower() == "approved"
    ]


def glossary_hash(entries: Sequence[Mapping[str, Any]]) -> str:
    text = json.dumps(
        [
            {
                key: entry.get(key)
                for key in (
                    "id",
                    "en_us",
                    "aliases",
                    "zh_cn",
                    "zh_meme",
                    "sfw",
                    "sfc",
                    "match",
                    "status",
                )
            }
            for entry in entries
        ],
        ensure_ascii=False,
        sort_keys=True,
    )
    return sha1_text(text)[:12]


# ---------------------------------------------------------------------------
# Matching
# ---------------------------------------------------------------------------

def entry_variants(entry: Mapping[str, Any]) -> list[str]:
    values = [str(entry.get("en_us") or "")]
    values.extend(str(alias) for alias in entry.get("aliases") or [])
    seen: list[str] = []
    for value in values:
        value = value.strip()
        if value and value.lower() not in {item.lower() for item in seen}:
            seen.append(value)
    return seen


def term_regex(term: str, *, word: bool = True) -> re.Pattern[str] | None:
    term = (term or "").strip()
    if not term:
        return None
    escaped = re.escape(term)
    if word and _ASCII_WORD.match(term):
        return re.compile(rf"(?<![A-Za-z0-9]){escaped}(?![A-Za-z0-9])", re.I)
    return re.compile(escaped, re.I)


def term_in_text(entry: Mapping[str, Any], text: str) -> bool:
    text = text or ""
    if not text:
        return False
    word = str(entry.get("match") or "word").lower() != "substring"
    return any(term_regex(term, word=word).search(text) for term in entry_variants(entry))


def term_in_key(entry: Mapping[str, Any], key: str) -> bool:
    normalized = re.sub(r"[^a-z0-9]+", "_", (key or "").lower())
    for variant in entry_variants(entry):
        form = key_form(variant)
        if not form:
            continue
        if re.search(rf"(?<![a-z0-9]){re.escape(form)}(?![a-z0-9])", normalized):
            return True
    return False


def entry_matches(entry: Mapping[str, Any], key: str, en_us: str) -> bool:
    return term_in_text(entry, en_us) or term_in_key(entry, key)


# ---------------------------------------------------------------------------
# generate: cherry-pick
# ---------------------------------------------------------------------------

def select_entries(
    entries: Sequence[Mapping[str, Any]],
    *,
    en_texts: Sequence[str] = (),
    zh_texts: Sequence[str] = (),
    keys: Sequence[str] = (),
    limit: int = 40,
) -> list[dict[str, Any]]:
    """Pick the entries that plausibly matter for one batch.

    Scoring favours English hits (the model needs the mapping), then official
    Chinese hits (the batch already uses the official term and would drift),
    then key slugs.
    """

    scored: list[tuple[int, str, dict[str, Any]]] = []
    for entry in entries:
        score = 0
        for text in en_texts:
            if term_in_text(entry, text):
                score += 3
        for text in zh_texts:
            official = str(entry.get("zh_cn") or "")
            if official and official in (text or ""):
                score += 2
        for key in keys:
            if term_in_key(entry, key):
                score += 2
        if score:
            scored.append((score, str(entry.get("id") or ""), dict(entry)))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [entry for _, _, entry in scored[:limit]]


def for_llm(entry: Mapping[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": entry.get("id"),
        "en_us": entry.get("en_us"),
        "zh_cn": entry.get("zh_cn"),
        "zh_meme": entry.get("zh_meme"),
        "notes": entry.get("notes") or "",
    }
    for layer in ("sfw", "sfc"):
        if entry.get(layer):
            payload[layer] = entry[layer]
    return payload


# ---------------------------------------------------------------------------
# Review / validate: violations
# ---------------------------------------------------------------------------

def violation(entry: Mapping[str, Any], value: str) -> dict[str, Any] | None:
    """Return a finding dict when ``value`` drops this entry's rendering."""

    meme = str(entry.get("zh_meme") or "")
    if not meme or meme in (value or ""):
        return None
    return {
        "id": entry.get("id"),
        "en_us": entry.get("en_us"),
        "zh_cn": entry.get("zh_cn") or "",
        "zh_meme": meme,
        "sfw": entry.get("sfw"),
        "sfc": entry.get("sfc"),
        "notes": entry.get("notes") or "",
        "severity": str(entry.get("severity") or "error").upper(),
        "message": (
            f"术语“{entry.get('en_us')}”应统一为“{meme}”（术语表 {entry.get('id')}）"
            + (f"；{entry.get('notes')}" if entry.get("notes") else "")
        ),
    }


def check_value(
    entries: Sequence[Mapping[str, Any]],
    *,
    key: str,
    en_us: str,
    value: str,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for entry in entries:
        if not entry_matches(entry, key, en_us):
            continue
        item = violation(entry, value)
        if item:
            item["key"] = key
            item["code"] = "GLOSSARY_TERM"
            item["actual"] = value
            item["expected"] = entry.get("zh_meme")
            findings.append(item)
    return findings


def check_values(
    entries: Sequence[Mapping[str, Any]],
    values: Sequence[Mapping[str, Any]],
    en_us: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Check ``[{"key":..., "value":...}, ...]`` against approved entries."""

    if not entries:
        return []
    en_us = en_us or {}
    findings: list[dict[str, Any]] = []
    for item in values:
        key = str(item.get("key") or "")
        value = item.get("value")
        if not key or not isinstance(value, str) or not value:
            continue
        findings.extend(
            check_value(
                entries,
                key=key,
                en_us=str(en_us.get(key) or item.get("en_us") or ""),
                value=value,
            )
        )
    return findings


def suggest_fix(entry: Mapping[str, Any], value: str) -> str | None:
    """Mechanically apply a term inside ``value`` (preview / one-click fix).

    Only replaces the official Chinese rendering; an invented synonym cannot
    be fixed deterministically and stays a human decision.
    """

    official = str(entry.get("zh_cn") or "")
    meme = str(entry.get("zh_meme") or "")
    if not official or not meme or official not in (value or ""):
        return None
    return value.replace(official, meme)


# ---------------------------------------------------------------------------
# apply: overlay fallback
# ---------------------------------------------------------------------------

def overlay_mapping(
    entries: Sequence[Mapping[str, Any]], layer: str
) -> dict[str, str]:
    """``zh_meme`` -> safe variant for the sfc/sfw overlay.

    Fallback chain: ``sfc`` uses ``sfc`` then ``sfw``; ``sfw`` uses ``sfw``.
    """

    if layer not in {"sfc", "sfw"}:
        raise ValueError(f"未知覆盖层：{layer}")
    mapping: dict[str, str] = {}
    for entry in entries:
        meme = str(entry.get("zh_meme") or "")
        if not meme:
            continue
        variant = entry.get("sfc") if layer == "sfc" else entry.get("sfw")
        if not variant and layer == "sfc":
            variant = entry.get("sfw")
        variant = str(variant or "")
        if variant and variant != meme:
            mapping[meme] = variant
    return mapping


# ---------------------------------------------------------------------------
# Mutation
# ---------------------------------------------------------------------------

def _find_by_id(data: Mapping[str, Any], entry_id: str) -> dict[str, Any] | None:
    for entry in data.get("entries") or []:
        if entry.get("id") == entry_id:
            return entry
    return None


def _duplicate_of(
    data: Mapping[str, Any], entry: Mapping[str, Any]
) -> dict[str, Any] | None:
    wanted = {variant.lower() for variant in entry_variants(entry)}
    for existing in data.get("entries") or []:
        current = {variant.lower() for variant in entry_variants(existing)}
        if wanted & current:
            return existing
    return None


def add_entries(
    data: dict[str, Any],
    raws: Sequence[Mapping[str, Any]],
    *,
    status: str = "draft",
    source: str = "manual",
    by: str = "human",
    update: bool = False,
) -> dict[str, list[str]]:
    """Add normalised entries in place; return ``added``/``updated``/``skipped``."""

    result: dict[str, list[str]] = {"added": [], "updated": [], "skipped": []}
    entries = data.setdefault("entries", [])
    taken_ids = {str(entry.get("id")) for entry in entries}
    for raw in raws:
        try:
            entry = normalize_entry(raw, status=status, source=source, by=by)
        except ValueError as exc:
            result.setdefault("invalid", []).append(f"{raw!r}：{exc}")
            continue
        duplicate = _duplicate_of(data, entry)
        if duplicate is not None:
            same_value = (
                str(duplicate.get("zh_meme") or "") == entry["zh_meme"]
                and str(duplicate.get("status") or "") == entry["status"]
            )
            if same_value:
                result["skipped"].append(entry["id"])
                continue
            if not update:
                result["skipped"].append(
                    f"{entry['en_us']}（已存在 {duplicate.get('id')}，加 --update 覆盖）"
                )
                continue
            for field in (
                "zh_cn",
                "zh_meme",
                "sfw",
                "sfc",
                "notes",
                "severity",
                "status",
                "match",
                "aliases",
                "tags",
                "source",
                "created_by",
            ):
                duplicate[field] = entry[field]
            duplicate["updated_at"] = entry["updated_at"]
            result["updated"].append(str(duplicate["id"]))
            continue
        if entry["id"] in taken_ids:
            entry["id"] = make_id(entry["en_us"], taken_ids)
        taken_ids.add(entry["id"])
        entries.append(entry)
        result["added"].append(entry["id"])
    if result["added"] or result["updated"]:
        data["updated_at"] = now_iso()
    return result


def set_entry(data: dict[str, Any], entry_id: str, changes: Mapping[str, Any]) -> dict[str, Any]:
    entry = _find_by_id(data, entry_id)
    if entry is None:
        raise CliError(
            f"术语表里没有 {entry_id}",
            ExitCode.ERROR,
            code="GLOSSARY_NOT_FOUND",
            next_command="python scripts/glossary.py list",
        )
    for field in (
        "zh_cn",
        "zh_meme",
        "sfw",
        "sfc",
        "notes",
        "severity",
        "status",
        "match",
        "created_by",
    ):
        if field in changes:
            entry[field] = changes[field]
    entry["updated_at"] = now_iso()
    data["updated_at"] = now_iso()
    return entry


def remove_entry(data: dict[str, Any], entry_id: str) -> bool:
    entries = data.get("entries") or []
    kept = [entry for entry in entries if entry.get("id") != entry_id]
    if len(kept) == len(entries):
        return False
    data["entries"] = kept
    data["updated_at"] = now_iso()
    return True


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _print_result(result: Mapping[str, list[str]]) -> None:
    print(
        f"  新增 {len(result.get('added') or [])} / "
        f"更新 {len(result.get('updated') or [])} / "
        f"跳过 {len(result.get('skipped') or [])}"
    )
    if result.get("invalid"):
        print(f"  不合法 {len(result['invalid'])} 条：")
        for item in result["invalid"][:10]:
            print(f"  - {item}")


def cmd_list(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    entries = list(data.get("entries") or [])
    if args.status:
        entries = [e for e in entries if e.get("status") == args.status]
    if args.search:
        needle = args.search.lower()
        entries = [
            e
            for e in entries
            if needle
            in " ".join(
                str(e.get(key) or "")
                for key in ("id", "en_us", "zh_cn", "zh_meme", "notes")
            ).lower()
        ]
    if args.json:
        print(json.dumps(entries, ensure_ascii=False, indent=2))
        return ExitCode.OK
    if not entries:
        print("术语表为空（或没有匹配项）。")
        return ExitCode.OK
    for entry in entries:
        layers = []
        if entry.get("sfw"):
            layers.append(f"sfw={entry['sfw']}")
        if entry.get("sfc"):
            layers.append(f"sfc={entry['sfc']}")
        extra = ("；" + "，".join(layers)) if layers else ""
        print(
            f"[{entry.get('status')}] {entry.get('id')}  "
            f"{entry.get('en_us')} → {entry.get('zh_meme')}"
            f"（官方 {entry.get('zh_cn') or '—'}；{entry.get('severity')}）{extra}"
        )
        if entry.get("notes"):
            print(f"    {entry['notes']}")
    print(f"共 {len(entries)} 条。")
    return ExitCode.OK


def cmd_add(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    raw = {
        "en_us": args.en_us,
        "zh_cn": args.zh_cn or "",
        "zh_meme": args.zh_meme,
        "sfw": args.sfw,
        "sfc": args.sfc,
        "notes": args.notes or "",
        "severity": args.severity,
        "status": "draft" if args.draft else "approved",
        "source": "cli",
        "aliases": args.aliases or [],
    }
    result = add_entries(
        data,
        [raw],
        status=raw["status"],
        source="cli",
        update=args.update,
    )
    if result.get("added") or result.get("updated"):
        save_glossary(data, args.glossary)
    _print_result(result)
    print("  下一步：python scripts/glossary.py list")
    return ExitCode.ERROR if result.get("invalid") else ExitCode.OK


def cmd_set(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    changes = {
        key: value
        for key, value in (
            ("zh_cn", args.zh_cn),
            ("zh_meme", args.zh_meme),
            ("sfw", args.sfw),
            ("sfc", args.sfc),
            ("notes", args.notes),
            ("severity", args.severity),
            ("status", args.status),
            ("match", args.match),
        )
        if value is not None
    }
    if not changes:
        raise CliError(
            "没有要修改的字段",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
            next_command="python scripts/glossary.py set --id <id> --zh-meme <新译>",
        )
    if "zh_meme" in changes and not str(changes["zh_meme"]).strip():
        raise CliError(
            "zh_meme 不能为空",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
            next_command="python scripts/glossary.py set --id <id> --zh-meme <新译>",
        )
    entry = set_entry(data, args.id, changes)
    save_glossary(data, args.glossary)
    print(f"✔ 已更新 {entry['id']}：{entry['en_us']} → {entry['zh_meme']}")
    return ExitCode.OK


def cmd_approve(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    entry = set_entry(
        data,
        args.id,
        {"status": "approved", "created_by": args.by or "human"},
    )
    save_glossary(data, args.glossary)
    print(f"✔ 已批准 {entry['id']}：{entry['en_us']} → {entry['zh_meme']}")
    return ExitCode.OK


def cmd_remove(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    entry = _find_by_id(data, args.id)
    if entry is None:
        raise CliError(
            f"术语表里没有 {args.id}",
            ExitCode.ERROR,
            code="GLOSSARY_NOT_FOUND",
            next_command="python scripts/glossary.py list",
        )
    if not args.yes:
        print(f"将删除 {entry['id']}：{entry['en_us']} → {entry['zh_meme']}")
        print("  这是数据改动；确认后加 --yes。")
        return ExitCode.OK
    remove_entry(data, args.id)
    save_glossary(data, args.glossary)
    print(f"✔ 已删除 {args.id}")
    return ExitCode.OK


def _read_import_file(path: str) -> list[dict[str, Any]]:
    source = Path(path).expanduser()
    if not source.exists():
        raise CliError(
            f"文件不存在：{source}",
            ExitCode.ERROR,
            code="GLOSSARY_IMPORT_MISSING",
            next_command="python scripts/review.py sheet  # 导出决策 JSON 时带术语草案",
        )
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CliError(
            f"不是合法 JSON：{exc}",
            ExitCode.ERROR,
            code="GLOSSARY_IMPORT_INVALID",
        ) from exc
    if isinstance(data, list):
        entries = data
    elif isinstance(data, dict):
        entries = data.get("glossary") or data.get("entries") or []
    else:
        entries = []
    if not isinstance(entries, list):
        raise CliError(
            "术语条目必须是数组",
            ExitCode.ERROR,
            code="GLOSSARY_IMPORT_INVALID",
        )
    return [entry for entry in entries if isinstance(entry, dict)]


def cmd_import(args: argparse.Namespace) -> int:
    raw_entries = _read_import_file(args.file)
    if not raw_entries:
        raise CliError(
            "文件里没有术语条目",
            ExitCode.ERROR,
            code="GLOSSARY_IMPORT_EMPTY",
        )
    data = load_glossary(args.glossary)
    status = "approved" if args.approve else "draft"
    result = add_entries(
        data,
        raw_entries,
        status=status,
        source="review",
        by=args.by or "sheet",
        update=args.update,
    )
    if result.get("added") or result.get("updated"):
        save_glossary(data, args.glossary)
    _print_result(result)
    if result.get("added") and not args.approve:
        print("  这些是 draft；复核后运行：")
        print("  python scripts/glossary.py list --status draft")
        print("  python scripts/glossary.py approve --id <id> --by <name>")
    return ExitCode.ERROR if result.get("invalid") else ExitCode.OK


def _effective_row_value(row: Mapping[str, str]) -> str:
    value = row.get("final_zh_meme") or ""
    if value:
        return value
    decision = (row.get("decision") or "").strip()
    status = (row.get("status") or "").strip().upper()
    if decision in {"accepted", "edited"}:
        if status == "KEEP":
            return row.get("zh_cn") or ""
        return row.get("proposed") or row.get("zh_cn") or ""
    if decision == "rejected":
        return ""
    # Pending: the thing that would be written if the suggestion is accepted.
    return row.get("proposed") or row.get("zh_cn") or ""


def cmd_check(args: argparse.Namespace) -> int:
    data = load_glossary(args.glossary)
    entries = approved_entries(data)
    if not entries:
        print("术语表没有 approved 条目；无需检查。")
        return ExitCode.OK
    values: list[dict[str, Any]] = []
    en_us: dict[str, str] = {}
    if args.corpus:
        main = load_main()
        version = args.version or ""
        if not version:
            latest = _latest_run_name()
            manifest = (
                read_json(TOOL_DIR / "runs" / latest / "manifest.json", default={}) or {}
            )
            version = str(manifest.get("target") or latest)
        vanilla = cached_vanilla(version)
        en_us.update(vanilla.get("en_us") or {})
        for key, value in main.items():
            values.append({"key": key, "value": value})
    if args.run:
        run_dir = resolve_run_dir(args.run)
        rows = read_review(run_dir / "review.csv")
        manifest = read_json(run_dir / "manifest.json", default={}) or {}
        version = str(manifest.get("target") or run_dir.name)
        vanilla = cached_vanilla(version)
        en_us.update(vanilla.get("en_us") or {})
        for row in rows:
            value = _effective_row_value(row)
            if value:
                values.append({"key": row["key"], "value": value, "en_us": row.get("en_us") or ""})
    if not values:
        raise CliError(
            "没有可检查的文本；指定 --run 或 --corpus",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
            next_command="python scripts/glossary.py check --corpus",
        )
    findings = check_values(entries, values, en_us)
    errors = [f for f in findings if f.get("severity") == "ERROR"]
    if args.json:
        print(json.dumps({"findings": findings, "errors": len(errors)}, ensure_ascii=False, indent=2))
    else:
        if not findings:
            print(f"✔ 术语检查通过（{len(values)} 条文本 / {len(entries)} 条术语）")
            return ExitCode.OK
        for finding in findings[: args.limit]:
            message = str(finding["message"]).rstrip("。；; ")
            print(
                f"[{finding['severity']}] {finding['key']}: "
                f"{message}；实际“{finding['actual']}”"
            )
        if len(findings) > args.limit:
            print(f"…… 另有 {len(findings) - args.limit} 条")
        print(
            f"共 {len(findings)} 条违约（ERROR {len(errors)} / "
            f"其余 {len(findings) - len(errors)}）"
        )
    return ExitCode.VALIDATION_ERROR if errors else ExitCode.OK


def _latest_run_name() -> str:
    if not (TOOL_DIR / "runs").exists():
        return ""
    candidates = [
        child for child in (TOOL_DIR / "runs").iterdir() if child.is_dir()
    ]
    if not candidates:
        return ""
    return max(candidates, key=lambda child: child.stat().st_mtime).name


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="项目术语表：生成提示、评审替换、一致性校验")
    parser.add_argument(
        "--glossary",
        default=None,
        help=f"术语表路径（默认 {pretty_relative(GLOSSARY_JSON)}）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    list_parser = sub.add_parser("list", help="列出术语")
    list_parser.add_argument("--status", choices=GLOSSARY_STATUSES)
    list_parser.add_argument("--search")
    list_parser.add_argument("--json", action="store_true")
    list_parser.set_defaults(func=cmd_list)

    add_parser = sub.add_parser("add", help="新增术语（默认直接 approved）")
    add_parser.add_argument("--en-us", required=True)
    add_parser.add_argument("--zh-cn", default="")
    add_parser.add_argument("--zh-meme", required=True)
    add_parser.add_argument("--sfw", default=None)
    add_parser.add_argument("--sfc", default=None)
    add_parser.add_argument("--notes", default="")
    add_parser.add_argument("--aliases", nargs="*", default=[])
    add_parser.add_argument("--severity", choices=GLOSSARY_SEVERITIES, default="error")
    add_parser.add_argument("--draft", action="store_true", help="只落 draft")
    add_parser.add_argument("--update", action="store_true", help="覆盖同义术语")
    add_parser.set_defaults(func=cmd_add)

    set_parser = sub.add_parser("set", help="修改术语字段")
    set_parser.add_argument("--id", required=True)
    set_parser.add_argument("--zh-cn")
    set_parser.add_argument("--zh-meme")
    set_parser.add_argument("--sfw")
    set_parser.add_argument("--sfc")
    set_parser.add_argument("--notes")
    set_parser.add_argument("--severity", choices=GLOSSARY_SEVERITIES)
    set_parser.add_argument("--status", choices=GLOSSARY_STATUSES)
    set_parser.add_argument("--match", choices=GLOSSARY_MATCHES)
    set_parser.set_defaults(func=cmd_set)

    approve_parser = sub.add_parser("approve", help="批准 draft 术语")
    approve_parser.add_argument("--id", required=True)
    approve_parser.add_argument("--by", default=None)
    approve_parser.set_defaults(func=cmd_approve)

    remove_parser = sub.add_parser("remove", help="删除术语")
    remove_parser.add_argument("--id", required=True)
    remove_parser.add_argument("--yes", action="store_true")
    remove_parser.set_defaults(func=cmd_remove)

    import_parser = sub.add_parser("import", help="导入网页导出的术语草案")
    import_parser.add_argument("--file", required=True)
    import_parser.add_argument("--approve", action="store_true")
    import_parser.add_argument("--by", default=None)
    import_parser.add_argument("--update", action="store_true")
    import_parser.set_defaults(func=cmd_import)

    check_parser = sub.add_parser("check", help="按术语表检查运行产物/主文件")
    check_parser.add_argument("--run", default=None)
    check_parser.add_argument("--corpus", action="store_true", help="检查主文件 zh_meme.json")
    check_parser.add_argument("--version", default=None, help="--corpus 的版本（默认最近一次 run）")
    check_parser.add_argument("--json", action="store_true")
    check_parser.add_argument("--limit", type=int, default=40)
    check_parser.set_defaults(func=cmd_check)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    ensure_tool_dependencies()
    return int(args.func(args))


if __name__ == "__main__":
    cli(main)
