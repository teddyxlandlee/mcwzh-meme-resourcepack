#!/usr/bin/env python3
"""Term revisions / rework: impact surface and rework review table.

    python scripts/rework.py runs/26.4-rc-1 --list
    python scripts/rework.py runs/26.4-rc-1 --create --old 红石 --new 赤石 --scope global
    python scripts/rework.py runs/26.4-rc-1 --create --from-key entity.minecraft.frostbite \
        --old 冻尸 --new 霜咬 --scope term
    python scripts/rework.py runs/26.4-rc-1 --from-json rework-....json
    python scripts/rework.py runs/26.4-rc-1 --approve TR-2026-12-001 --by alice
    python scripts/rework.py runs/26.4-rc-1 --revision TR-2026-12-001

``exact_value`` (values containing the old term) and ``key_slug`` (keys in the
explicit scope) are hard coverage requirements; ``neighbor`` / ``lexicon`` are
supplementary and never excuse a missing exact match.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import re
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

from common import (
    SFC_JSON,
    SFW_JSON,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    family_of,
    load_main,
    load_progress,
    mapped_value,
    now_iso,
    pretty_relative,
    read_json,
    read_review,
    read_text,
    require_run_dir,
    save_progress,
    sha1_text,
    stage_three_lines,
    version_from_run_dir,
    write_json_atomic,
    write_text_atomic,
)
from related import build_corpus, related_for
from validate import (
    check_format_codes,
    check_newlines,
    check_placeholders,
    parse_placeholders,
    summarize,
)

REWORK_COLUMNS = [
    "key",
    "en_us",
    "zh_cn",
    "current",
    "proposed",
    "sfc_value",
    "sfw_value",
    "action",
    "decision",
    "reviewer",
    "notes",
]

REVISION_STATUSES = {"draft", "approved", "applied", "rolled_back"}


def revisions_path(run_dir: Path) -> Path:
    return run_dir / "term_revisions.json"


def load_ledger(run_dir: Path) -> dict[str, Any]:
    ledger = read_json(revisions_path(run_dir), default=None)
    if not isinstance(ledger, dict):
        ledger = {"schema": 1, "revisions": []}
    ledger.setdefault("schema", 1)
    ledger.setdefault("revisions", [])
    return ledger


def save_ledger(run_dir: Path, ledger: dict[str, Any]) -> None:
    write_json_atomic(revisions_path(run_dir), ledger, indent=2)


def _next_id(revisions: list[dict[str, Any]]) -> str:
    month = datetime.now().strftime("%Y-%m")
    prefix = f"TR-{month}-"
    numbers = []
    for revision in revisions:
        match = re.match(re.escape(prefix) + r"(\d+)$", str(revision.get("id") or ""))
        if match:
            numbers.append(int(match.group(1)))
    return f"{prefix}{max(numbers, default=0) + 1:03d}"


def create_revision(
    run_dir: Path,
    *,
    old_term: str,
    new_term: str,
    scope: str,
    keys: list[str],
    rationale: str,
    supplement: str,
    sfc_map: dict[str, str],
    sfw_map: dict[str, str],
) -> dict[str, Any]:
    if scope not in {"entry", "family", "term", "global"}:
        raise CliError(
            f"scope 只能是 entry|family|term|global：{scope}",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
        )
    if not old_term or not new_term:
        raise CliError(
            "--old / --new 不能为空",
            ExitCode.ERROR,
            code="INVALID_ARGUMENT",
        )
    ledger = load_ledger(run_dir)
    revisions = ledger["revisions"]
    revision = {
        "id": _next_id(revisions),
        "old_term": old_term,
        "new_term": new_term,
        "scope": scope,
        "keys": keys,
        "rationale": rationale,
        "supplement": supplement,
        "sfc_map": sfc_map or {old_term: new_term},
        "sfw_map": sfw_map or {old_term: new_term},
        "risk_flags": [],
        "status": "draft",
        "round": 1,
        "max_rounds": 3,
        "affected_keys": [],
        "approved_by": None,
        "created_at": now_iso(),
        "approved_at": None,
        "applied_at": None,
    }
    revisions.append(revision)
    save_ledger(run_dir, ledger)
    return revision


def approve_revision(run_dir: Path, revision_id: str, approved_by: str) -> dict[str, Any]:
    ledger = load_ledger(run_dir)
    revision = next(
        (r for r in ledger["revisions"] if r.get("id") == revision_id), None
    )
    if revision is None:
        raise CliError(
            f"找不到 revision：{revision_id}",
            ExitCode.ERROR,
            code="KEY_MISSING",
            next_command="python scripts/rework.py runs/<version> --list",
        )
    revision["status"] = "approved"
    revision["approved_by"] = approved_by
    revision["approved_at"] = now_iso()
    save_ledger(run_dir, ledger)
    return revision


def _affected_keys(
    revision: dict[str, Any], main: dict[str, str], run_dir: Path
) -> dict[str, list[str]]:
    old = str(revision.get("old_term") or "")
    new = str(revision.get("new_term") or "")
    scope = str(revision.get("scope") or "global")
    explicit = [str(k) for k in revision.get("keys") or [] if k]

    corpus = build_corpus(
        run_dir, main=main, rows=read_review(run_dir / "review.csv")
    )
    values: dict[str, str] = {}
    for key, entry in corpus.entries.items():
        value = entry.get("current") or entry.get("proposed") or ""
        if value:
            values[key] = value

    exact = sorted(key for key, value in values.items() if old and old in value)
    slug: set[str] = set()
    if old:
        slug.update(key for key in corpus.entries if old in key)
    if new:
        slug.update(key for key in corpus.entries if new in key)
    slug.update(key for key in explicit if key in corpus.entries)

    if scope == "family":
        # Alias-aware family (advancement -> advancements, realms -> mco).
        families = {family_of(key) for key in explicit}
        if families:
            slug.update(
                key for key in corpus.entries if family_of(key) in families
            )
    elif scope == "term":
        # Term propagation follows key tokens / English tokens / values, not
        # the namespace bucket.  New (not-yet-applied) keys are included so
        # the review round can act on them too.
        for key in explicit:
            for item in related_for(
                corpus, key, old_term=old, new_term=new, limit=100
            ):
                slug.add(item["key"])

    slug -= set(exact)
    return {"exact_value": exact, "key_slug": sorted(slug)}


def _format_safe(original: str, proposed: str, official: str | None) -> bool:
    findings: list[dict[str, Any]] = []
    baseline = official if official is not None else original
    check_placeholders("", proposed, baseline, findings)
    check_format_codes("", proposed, baseline, findings)
    return not any(f.get("severity") == "ERROR" for f in findings)


def compute_affected(
    run_dir: Path,
    revision: dict[str, Any],
    *,
    write: bool = True,
) -> dict[str, Any]:
    target = version_from_run_dir(run_dir)
    vanilla = ensure_vanilla(target, verbose=False)
    zh_cn = vanilla["zh_cn"]
    en_us = vanilla["en_us"]
    main = load_main()
    old = str(revision.get("old_term") or "")
    new = str(revision.get("new_term") or "")
    groups = _affected_keys(revision, main, run_dir)
    review_rows = {
        str(row.get("key")): row
        for row in read_review(run_dir / "review.csv")
    }
    sfc_map = revision.get("sfc_map") or {}
    sfw_map = revision.get("sfw_map") or {}

    items: list[dict[str, Any]] = []
    for match, keys in (
        ("exact_value", groups["exact_value"]),
        ("key_slug", groups["key_slug"]),
    ):
        for key in keys:
            review_row = review_rows.get(key)
            current = main.get(key)
            if current is None and review_row is not None:
                current = review_row.get("proposed") or review_row.get("zh_cn") or ""
            if current is None:
                continue
            if match == "exact_value":
                proposed = current.replace(old, new) if old else None
                official = zh_cn.get(key)
                action = (
                    "mechanical"
                    if proposed
                    and proposed != current
                    and _format_safe(current, proposed, official)
                    else "rewrite"
                )
                reason = f"值包含旧术语“{old}”，按术语修订替换"
            else:
                proposed = None
                action = "review"
                reason = "key 在修订范围内，但值不含旧术语；需人工确认是否为引用/专名"
            if key in (revision.get("term_exceptions") or []):
                action = "no_change"
                proposed = None
                reason = "已登记 term_exceptions，不跟随本次改名"
            sfc_value = (
                mapped_value(proposed, sfc_map) if proposed and sfc_map else None
            )
            sfw_value = (
                mapped_value(proposed, sfw_map) if proposed and sfw_map else None
            )
            items.append(
                {
                    "key": key,
                    "match": match,
                    "action": action,
                    "main_current": current,
                    "proposed": proposed,
                    "sfc_value": sfc_value,
                    "sfw_value": sfw_value,
                    "reason": reason,
                }
            )

    # Coverage: every exact_value and key_slug match must be present.
    present = {(item["key"], item["match"]) for item in items}
    missing = [
        (key, match)
        for match, keys in groups.items()
        for key in keys
        if (key, match) not in present
    ]
    if missing:
        raise CliError(
            f"影响面漏项 {len(missing)} 条（不应发生）",
            ExitCode.VALIDATION_ERROR,
            code="REWORK_INCOMPLETE",
            detail=str(missing[:10]),
        )

    affected = {
        "revision_id": revision.get("id"),
        "generated_at": now_iso(),
        "target": target,
        "old_term": old,
        "new_term": new,
        "scope": revision.get("scope"),
        "items": items,
        "coverage": {
            "exact_value": len(groups["exact_value"]),
            "key_slug": len(groups["key_slug"]),
            "total": len(items),
        },
    }
    if write:
        write_json_atomic(run_dir / "affected.json", affected, indent=2)
        rows = [
            {
                "key": item["key"],
                "en_us": en_us.get(item["key"], ""),
                "zh_cn": zh_cn.get(item["key"], ""),
                "current": item["main_current"],
                "proposed": item["proposed"] or "",
                "sfc_value": item["sfc_value"] or "",
                "sfw_value": item["sfw_value"] or "",
                "action": item["action"],
                "decision": "pending",
                "reviewer": "",
                "notes": item["reason"],
            }
            for item in items
        ]
        buffer = io.StringIO(newline="")
        writer = csv.DictWriter(buffer, fieldnames=REWORK_COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
        write_text_atomic(run_dir / "rework-review.csv", buffer.getvalue())

        ledger = load_ledger(run_dir)
        for stored in ledger["revisions"]:
            if stored.get("id") == revision.get("id"):
                stored["affected_keys"] = [item["key"] for item in items]
                stored["affected_at"] = now_iso()
                break
        save_ledger(run_dir, ledger)
    return affected


# ---------------------------------------------------------------------------
# Validation entry point used by validate.py --rework
# ---------------------------------------------------------------------------

def _finding(
    findings: list[dict[str, Any]],
    severity: str,
    code: str,
    message: str,
    *,
    key: str | None = None,
) -> None:
    findings.append(
        {"severity": severity, "code": code, "message": message, "key": key}
    )


def validate_rework(
    run_dir: Path,
    zh_cn: dict[str, str],
    main: dict[str, str],
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    ledger = load_ledger(run_dir)
    ids = [str(r.get("id")) for r in ledger["revisions"]]
    for duplicate, count in Counter(ids).items():
        if count > 1:
            _finding(findings, "ERROR", "JSON_INVALID", f"revision id 重复：{duplicate}")
    for revision in ledger["revisions"]:
        status = str(revision.get("status") or "")
        if status not in REVISION_STATUSES:
            _finding(
                findings,
                "ERROR",
                "JSON_INVALID",
                f"{revision.get('id')}: 非法 status {status}",
            )
        if status in {"approved", "applied"} and not revision.get("approved_by"):
            _finding(
                findings,
                "ERROR",
                "RISK_UNSIGNED",
                f"{revision.get('id')}: approved/applied 但没有 approved_by",
            )
        try:
            if int(revision.get("round") or 1) > int(revision.get("max_rounds") or 3):
                _finding(
                    findings,
                    "ERROR",
                    "JSON_INVALID",
                    f"{revision.get('id')}: round 超过 max_rounds",
                )
        except (TypeError, ValueError):
            _finding(
                findings,
                "ERROR",
                "JSON_INVALID",
                f"{revision.get('id')}: round/max_rounds 不是整数",
            )
        if status in {"approved", "applied"}:
            groups = _affected_keys(revision, main, run_dir)
            affected = read_json(run_dir / "affected.json", default={}) or {}
            recorded = {
                str(item.get("key"))
                for item in affected.get("items", [])
                if str(item.get("revision_id") or affected.get("revision_id"))
                == str(revision.get("id"))
            }
            missing = [
                key
                for key in groups["exact_value"] + groups["key_slug"]
                if key not in recorded
            ]
            if missing:
                _finding(
                    findings,
                    "ERROR",
                    "REWORK_INCOMPLETE",
                    f"{revision.get('id')}: 影响面漏 {len(missing)} 条：{missing[:5]}",
                )
            if status == "applied":
                leaked = sorted(
                    key
                    for key in groups["exact_value"]
                    if (revision.get("old_term") or "") in main.get(key, "")
                )
                if leaked:
                    _finding(
                        findings,
                        "ERROR",
                        "TERM_LEAK",
                        f"{revision.get('id')}: 主文件仍残留旧术语：{leaked[:5]}",
                    )

    rework_csv = run_dir / "rework-review.csv"
    if rework_csv.exists():
        text = read_text(rework_csv) or ""
        rows = list(csv.DictReader(io.StringIO(text)))
        for row in rows:
            if (row.get("decision") or "pending") == "pending":
                _finding(
                    findings,
                    "ERROR",
                    "REWORK_INCOMPLETE",
                    f"{row.get('key')}: rework-review.csv 仍是 pending",
                    key=row.get("key"),
                )
            if (row.get("action") or "") == "no_change" and not (row.get("notes") or "").strip():
                _finding(
                    findings,
                    "ERROR",
                    "REWORK_INCOMPLETE",
                    f"{row.get('key')}: no_change 必须写理由",
                    key=row.get("key"),
                )

    # Per-key sfc/sfw overrides must exist and match.
    sfc = read_json(SFC_JSON, default={}) or {}
    sfw = read_json(SFW_JSON, default={}) or {}
    for path, layer, data in ((SFC_JSON, "sfc", sfc), (SFW_JSON, "sfw", sfw)):
        text = read_text(rework_csv) if rework_csv.exists() else ""
        if not text:
            continue
        for row in csv.DictReader(io.StringIO(text)):
            if (row.get("decision") or "pending") not in {"accepted", "edited"}:
                continue
            value = (row.get(f"{layer}_value") or "").strip()
            if value and data.get(row.get("key")) != value:
                _finding(
                    findings,
                    "ERROR",
                    "OVERRIDE_MISSING",
                    f"{row.get('key')}: rework 指定 {layer}_value，但 add.json 不匹配",
                    key=row.get("key"),
                )
    return findings


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(
        description="术语修订台账与回炉影响面"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument("--list", action="store_true", help="列出 revision")
    parser.add_argument("--create", action="store_true", help="新建 draft revision")
    parser.add_argument("--old", default=None)
    parser.add_argument("--new", default=None)
    parser.add_argument(
        "--scope", default="global", choices=["entry", "family", "term", "global"]
    )
    parser.add_argument("--keys", default="", help="逗号分隔的 key 列表")
    parser.add_argument(
        "--from-key",
        default=None,
        help="以该 key 为种子；配合 --scope term 自动扩展相关键",
    )
    parser.add_argument(
        "--from-json",
        default=None,
        help="从决策单导出的术语修订草案 JSON 创建 draft",
    )
    parser.add_argument("--rationale", default="")
    parser.add_argument("--supplement", default="")
    parser.add_argument("--approve", default=None, help="revision id")
    parser.add_argument("--by", default="human", help="批准人")
    parser.add_argument("--revision", default=None, help="计算该 revision 的影响面")
    parser.add_argument("--check", action="store_true", help="校验影响面与台账")
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    target = version_from_run_dir(run_dir)
    keys = [k.strip() for k in args.keys.split(",") if k.strip()]
    if args.from_key:
        keys = [args.from_key, *[key for key in keys if key != args.from_key]]

    if args.list:
        ledger = load_ledger(run_dir)
        if not ledger["revisions"]:
            print("没有 revision。先用 --create 新建。")
        for revision in ledger["revisions"]:
            print(
                f"{revision.get('id')}  {revision.get('status'):<8} "
                f"{revision.get('old_term')} → {revision.get('new_term')}  "
                f"scope={revision.get('scope')}  affected={len(revision.get('affected_keys') or [])}"
            )
        return ExitCode.OK

    if args.from_json:
        try:
            draft = json.loads(Path(args.from_json).expanduser().read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise CliError(
                f"修订草案不是合法 JSON：{exc}",
                ExitCode.ERROR,
                code="REWORK_DRAFT_INVALID",
            ) from exc
        if not isinstance(draft, dict):
            raise CliError(
                "修订草案顶层必须是对象",
                ExitCode.ERROR,
                code="REWORK_DRAFT_INVALID",
            )
        draft_version = str(draft.get("version") or "").strip()
        if draft_version and draft_version != target:
            raise CliError(
                f"修订草案属于 {draft_version}，当前运行是 {target}",
                ExitCode.ERROR,
                code="VERSION_MISMATCH",
            )
        draft_keys = [
            str(key).strip()
            for key in (draft.get("keys") or [])
            if str(key).strip()
        ]
        revision = create_revision(
            run_dir,
            old_term=str(draft.get("old") or ""),
            new_term=str(draft.get("new") or ""),
            scope=str(draft.get("scope") or "term"),
            keys=draft_keys,
            rationale=str(draft.get("rationale") or "从决策单导出"),
            supplement="",
            sfc_map={},
            sfw_map={},
        )
        print(
            f"已创建 {revision['id']}（draft）。下一步："
            f"python scripts/rework.py runs/{target} --approve {revision['id']} --by <name>"
        )
        return ExitCode.OK

    if args.create:
        if not args.old or not args.new:
            parser.error("--create 需要 --old 和 --new")
        revision = create_revision(
            run_dir,
            old_term=args.old,
            new_term=args.new,
            scope=args.scope,
            keys=keys,
            rationale=args.rationale,
            supplement=args.supplement,
            sfc_map={},
            sfw_map={},
        )
        print(
            f"已创建 {revision['id']}（draft）。下一步："
            f"python scripts/rework.py runs/{target} --approve {revision['id']} --by <name>"
        )
        return ExitCode.OK

    if args.approve:
        revision = approve_revision(run_dir, args.approve, args.by)
        print(f"已批准 {revision['id']}（approved_by={args.by}）")
        return ExitCode.OK

    if args.check:
        findings = validate_rework(run_dir, ensure_vanilla(target, verbose=False)["zh_cn"], load_main())
        summary = summarize(findings)
        for item in findings:
            print(f"{item['severity']} {item['code']}: {item['message']}")
        print(
            f"ERROR {summary['errors']} / WARN {summary['warnings']} / "
            f"INFO {summary['infos']}"
        )
        return ExitCode.VALIDATION_ERROR if summary["errors"] else ExitCode.OK

    revision_id = args.revision
    if not revision_id:
        # Default: the most recent approved revision.
        ledger = load_ledger(run_dir)
        approved = [r for r in ledger["revisions"] if r.get("status") == "approved"]
        if not approved:
            raise CliError(
                "没有 approved 的 revision；先 --create / --approve",
                ExitCode.ERROR,
                code="KEY_MISSING",
                next_command=f"python scripts/rework.py runs/{target} --list",
            )
        revision = approved[-1]
    else:
        ledger = load_ledger(run_dir)
        revision = next(
            (r for r in ledger["revisions"] if r.get("id") == revision_id), None
        )
        if revision is None:
            raise CliError(
                f"找不到 revision：{revision_id}",
                ExitCode.ERROR,
                code="KEY_MISSING",
                next_command=f"python scripts/rework.py runs/{target} --list",
            )
        if revision.get("status") != "approved":
            raise CliError(
                f"{revision_id} 不是 approved（当前 {revision.get('status')}）",
                ExitCode.ERROR,
                code="REWORK_INCOMPLETE",
                next_command=(
                    f"python scripts/rework.py runs/{target} --approve {revision_id} --by <name>"
                ),
            )

    affected = compute_affected(run_dir, revision, write=True)
    coverage = affected["coverage"]
    stage_three_lines(
        f"回炉影响面 {revision.get('id')} → "
        f"{pretty_relative(run_dir / 'rework-review.csv')}",
        (
            f"items {coverage['total']} / exact_value {coverage['exact_value']} / "
            f"key_slug {coverage['key_slug']} / 覆盖率 100%"
        ),
        "人工复核 rework-review.csv 后：python scripts/finalize_review.py runs/%s --rework" % target,
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
