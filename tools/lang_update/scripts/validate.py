#!/usr/bin/env python3
"""Stage 4: deterministic validation.

    python scripts/validate.py runs/26.4-rc-1
    python scripts/validate.py runs/26.4-rc-1 --corpus   # audit current zh_meme

Rules are implemented in this module; README.md explains the user-facing
errors.  The baseline is the official ``zh_cn``
value, **not** ``en_us``: official Chinese legitimately reorders placeholders.
"""

from __future__ import annotations

import argparse
import re
from collections import Counter
from typing import Any

from glossary import check_values as glossary_check_values
from glossary import load_glossary as load_glossary_data
from glossary import approved_entries as glossary_approved

from common import (
    ALLOWLIST,
    BLOCK_TERM_RULES,
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    family_of,
    load_main,
    load_progress,
    mark_stage,
    now_iso,
    pretty_relative,
    read_candidates,
    read_json,
    read_review,
    require_run_dir,
    save_progress,
    split_slug,
    stage_three_lines,
    write_json_atomic,
)

PLACEHOLDER = re.compile(r"%(?:(\d+)\$)?([sdif])|%%")
FORMAT_CODE = re.compile(r"§.")

SEVERITY_ORDER = {"ERROR": 0, "WARN": 1, "INFO": 2}


# ---------------------------------------------------------------------------
# Individual rules
# ---------------------------------------------------------------------------

def parse_placeholders(value: str) -> dict[str, Any]:
    idx2type: dict[int, str] = {}
    literal_percent = 0
    order: list[int] = []
    explicit: list[bool] = []
    sequence = 0
    for match in PLACEHOLDER.finditer(value):
        if match.group(0) == "%%":
            literal_percent += 1
            continue
        index = int(match.group(1)) if match.group(1) else None
        typ = match.group(2)
        if index is None:
            sequence += 1
            index = sequence
        else:
            sequence = index
        idx2type[index] = typ
        order.append(index)
        explicit.append(match.group(1) is not None)
    return {
        "bindings": idx2type,
        "literal_percent": literal_percent,
        "order": order,
        "explicit": explicit,
    }


def _finding(
    findings: list[dict[str, Any]],
    key: str,
    severity: str,
    code: str,
    message: str,
    *,
    expected: Any = None,
    actual: Any = None,
    evidence: list[str] | None = None,
) -> None:
    findings.append(
        {
            "key": key,
            "severity": severity,
            "code": code,
            "message": message,
            "expected": expected,
            "actual": actual,
            "evidence": evidence or [],
        }
    )


def is_long_text(key: str) -> bool:
    if any(key.startswith(prefix) for prefix in ALLOWLIST["long_text_prefixes"]):
        return True
    if any(key.endswith(suffix) for suffix in ALLOWLIST["long_text_suffixes"]):
        return True
    return False


def check_placeholders(
    key: str, value: str, official: str, findings: list[dict[str, Any]]
) -> None:
    expected = parse_placeholders(official)
    actual = parse_placeholders(value)

    if expected["literal_percent"] != actual["literal_percent"]:
        _finding(
            findings,
            key,
            "ERROR",
            "PLACEHOLDER_MISSING",
            f"%% 数量不一致：zh_cn {expected['literal_percent']}，当前 {actual['literal_percent']}",
            expected=expected["literal_percent"],
            actual=actual["literal_percent"],
        )

    missing = sorted(set(expected["bindings"]) - set(actual["bindings"]))
    extra = sorted(set(actual["bindings"]) - set(expected["bindings"]))
    if missing:
        _finding(
            findings,
            key,
            "ERROR",
            "PLACEHOLDER_MISSING",
            f"缺少占位符索引 {missing}",
            expected=expected["bindings"],
            actual=actual["bindings"],
        )
    if extra:
        _finding(
            findings,
            key,
            "ERROR",
            "PLACEHOLDER_MISSING",
            f"新增了 zh_cn 没有的占位符索引 {extra}",
            expected=expected["bindings"],
            actual=actual["bindings"],
        )

    for index in sorted(set(expected["bindings"]) & set(actual["bindings"])):
        if expected["bindings"][index] != actual["bindings"][index]:
            severity = (
                "INFO" if key in ALLOWLIST["placeholder_type"] else "WARN"
            )
            _finding(
                findings,
                key,
                severity,
                "PLACEHOLDER_TYPE",
                (
                    f"占位符 %{index}$ 类型变化："
                    f"%{expected['bindings'][index]} → %{actual['bindings'][index]}"
                ),
                expected=f"%{expected['bindings'][index]}",
                actual=f"%{actual['bindings'][index]}",
            )

    # Unnumbered placeholders must keep their argument order.  If zh_cn uses
    # explicit indices, reordering is a legitimate official choice.
    if not missing and not extra and expected["order"]:
        if not any(expected["explicit"]) and actual["order"] != expected["order"]:
            _finding(
                findings,
                key,
                "WARN",
                "PLACEHOLDER_ORDER",
                (
                    "zh_cn 使用无编号占位符，当前值使用显式编号重排"
                    f"（绑定一致，需人工确认）：{expected['order']} → {actual['order']}"
                ),
                expected=expected["order"],
                actual=actual["order"],
            )


def check_format_codes(
    key: str, value: str, official: str, findings: list[dict[str, Any]]
) -> None:
    expected = Counter(FORMAT_CODE.findall(official))
    actual = Counter(FORMAT_CODE.findall(value))
    severity = "INFO" if key in ALLOWLIST["format_code"] else "ERROR"
    if expected == actual:
        if list(expected.elements()) != list(actual.elements()):
            _finding(
                findings,
                key,
                severity if severity == "INFO" else "WARN",
                "FORMAT_CODE",
                "§ 格式码顺序变化",
                expected=sorted(expected.elements()),
                actual=sorted(actual.elements()),
            )
        return
    if expected - actual:
        _finding(
            findings,
            key,
            severity,
            "FORMAT_CODE",
            f"缺少 § 格式码：{sorted((expected - actual).elements())}",
            expected=sorted(expected.elements()),
            actual=sorted(actual.elements()),
        )
    if actual - expected:
        _finding(
            findings,
            key,
            severity,
            "FORMAT_CODE",
            f"新增了 zh_cn 没有的 § 格式码：{sorted((actual - expected).elements())}",
            expected=sorted(expected.elements()),
            actual=sorted(actual.elements()),
        )
    if expected == actual and list(expected.elements()) != list(actual.elements()):
        _finding(
            findings,
            key,
            "WARN",
            "FORMAT_CODE",
            "§ 格式码顺序变化",
            expected=sorted(expected.elements()),
            actual=sorted(actual.elements()),
        )


def check_newlines(
    key: str, value: str, official: str, findings: list[dict[str, Any]]
) -> None:
    expected = official.count("\n")
    actual = value.count("\n")
    if actual < expected:
        _finding(
            findings,
            key,
            "WARN",
            "NEWLINE",
            f"换行/段落减少：{expected} → {actual}（可能丢信息）",
            expected=expected,
            actual=actual,
        )
    elif actual > expected:
        _finding(
            findings,
            key,
            "INFO",
            "NEWLINE",
            f"换行/段落增加：{expected} → {actual}",
            expected=expected,
            actual=actual,
        )


def check_whitespace(
    key: str, value: str, official: str, findings: list[dict[str, Any]]
) -> None:
    if value.strip() == official.strip() and value != official:
        _finding(
            findings,
            key,
            "WARN",
            "WHITESPACE",
            "首尾空白与 zh_cn 不一致",
            expected=repr(official),
            actual=repr(value),
        )


def check_length(
    key: str, value: str, official: str, findings: list[dict[str, Any]]
) -> None:
    if len(value) > 200:
        _finding(
            findings,
            key,
            "ERROR",
            "TOO_LONG",
            f"长度 {len(value)} 超过绝对上限 200",
            expected=200,
            actual=len(value),
        )
        return
    if is_long_text(key):
        return
    limit = max(2 * len(official), 40)
    if len(value) > limit:
        _finding(
            findings,
            key,
            "WARN",
            "TOO_LONG",
            f"长度 {len(value)} 超过短 UI 建议上限 {limit}（zh_cn {len(official)}）",
            expected=limit,
            actual=len(value),
        )


def build_term_evidence(main: dict[str, str], zh_cn: dict[str, str]) -> dict[str, str]:
    index: dict[str, str] = {}
    for key in main:
        if not key.startswith("block.minecraft.") or key not in zh_cn:
            continue
        _, _, suffix = split_slug(key)
        term = BLOCK_TERM_RULES.get(suffix)
        if term and term in main[key] and suffix not in index:
            index[suffix] = key
    return index


def check_terms(
    key: str,
    value: str,
    findings: list[dict[str, Any]],
    term_evidence: dict[str, str],
) -> None:
    if not key.startswith("block.minecraft."):
        return
    _, _, suffix = split_slug(key)
    term = BLOCK_TERM_RULES.get(suffix)
    if not term:
        return
    if key in ALLOWLIST["term_exceptions"]:
        return
    if term not in value:
        evidence = term_evidence.get(suffix)
        _finding(
            findings,
            key,
            "WARN",
            "TERM_TEMPLATE",
            f"{suffix} 通常包含“{term}”，当前值为“{value}”",
            expected=term,
            actual=value,
            evidence=[evidence] if evidence else [],
        )


def check_evidence(
    key: str,
    candidate: dict[str, Any],
    known_keys: set[str],
    findings: list[dict[str, Any]],
) -> None:
    evidence = [
        str(e) for e in candidate.get("evidence_keys", []) if str(e).strip()
    ]
    unknown = [e for e in evidence if e not in known_keys]
    if unknown:
        _finding(
            findings,
            key,
            "ERROR",
            "EVIDENCE_UNKNOWN",
            f"证据键不存在：{unknown[:5]}",
            expected=sorted(known_keys)[:0],
            actual=unknown,
        )
    if candidate.get("status") == "MODIFY" and len(evidence) < 2:
        _finding(
            findings,
            key,
            "WARN",
            "EVIDENCE_WEAK",
            f"MODIFY 只有 {len(evidence)} 条证据键（建议 ≥ 2）",
            expected=2,
            actual=len(evidence),
        )
    if evidence == [key]:
        _finding(
            findings,
            key,
            "WARN",
            "EVIDENCE_WEAK",
            "不能把 key 自己当作唯一证据",
            expected=2,
            actual=1,
        )


# ---------------------------------------------------------------------------
# Dataset-level checks
# ---------------------------------------------------------------------------

def check_glossary(
    values: list[dict[str, Any]],
    en_us: dict[str, str] | None,
    glossary_entries: list[dict[str, Any]] | None,
    findings: list[dict[str, Any]],
) -> None:
    """Flag values that drop a project-wide term (see ``glossary.py``)."""

    if not glossary_entries:
        return
    for item in glossary_check_values(glossary_entries, values, en_us):
        _finding(
            findings,
            str(item.get("key") or ""),
            str(item.get("severity") or "ERROR"),
            "GLOSSARY_TERM",
            str(item.get("message") or ""),
            expected=item.get("expected"),
            actual=item.get("actual"),
            evidence=[str(item.get("id") or "")],
        )


def validate_values(
    values: list[dict[str, Any]],
    zh_cn: dict[str, str],
    main: dict[str, str],
    *,
    known_keys: set[str],
    en_us: dict[str, str] | None = None,
    glossary_entries: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    term_evidence = build_term_evidence(main, zh_cn)
    for item in values:
        key = str(item["key"])
        value = item.get("value")
        if not isinstance(value, str) or not value:
            continue
        official = zh_cn.get(key)
        if official is None:
            # Compatibility key retained from zh_meme; no official baseline.
            continue
        check_placeholders(key, value, official, findings)
        check_format_codes(key, value, official, findings)
        check_newlines(key, value, official, findings)
        check_whitespace(key, value, official, findings)
        check_length(key, value, official, findings)
        check_terms(key, value, findings, term_evidence)
    check_glossary(values, en_us, glossary_entries, findings)
    return findings


def check_candidate_dataset(
    candidates: list[dict[str, Any]],
    diff: dict[str, Any],
    zh_cn: dict[str, str],
    *,
    known_keys: set[str],
    en_us: dict[str, str] | None = None,
    glossary_entries: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    new_keys = [str(entry["key"]) for entry in diff.get("new", [])]
    expected = set(new_keys)
    seen: Counter[str] = Counter()
    for candidate in candidates:
        seen[str(candidate.get("key"))] += 1
    duplicated = [k for k, count in seen.items() if count > 1]
    if duplicated:
        for key in duplicated:
            _finding(
                findings,
                key,
                "ERROR",
                "KEY_UNKNOWN",
                "candidates.jsonl 中 key 重复",
                actual=seen[key],
            )
    missing = expected - set(seen)
    for key in sorted(missing):
        _finding(
            findings,
            key,
            "ERROR",
            "KEY_MISSING",
            "new 键没有候选记录",
        )
    extra = set(seen) - expected
    for key in sorted(extra):
        _finding(
            findings,
            key,
            "ERROR",
            "KEY_UNKNOWN",
            "candidates.jsonl 含 diff.new 之外的 key",
        )

    values: list[dict[str, Any]] = []
    for candidate in candidates:
        key = str(candidate.get("key"))
        status = candidate.get("status")
        value = candidate.get("zh_meme")
        if status == "KEEP":
            values.append({"key": key, "value": value})
            if value != zh_cn.get(key):
                _finding(
                    findings,
                    key,
                    "ERROR",
                    "JSON_INVALID",
                    "KEEP 的值必须等于 zh_cn",
                    expected=zh_cn.get(key),
                    actual=value,
                )
        elif status == "MODIFY":
            if not isinstance(value, str) or not value:
                _finding(
                    findings,
                    key,
                    "ERROR",
                    "JSON_INVALID",
                    "MODIFY 缺少 zh_meme 候选值",
                )
            elif value == zh_cn.get(key):
                _finding(
                    findings,
                    key,
                    "WARN",
                    "JSON_INVALID",
                    "MODIFY 的值与 zh_cn 相同；应记为 KEEP",
                )
            else:
                values.append({"key": key, "value": value})
        elif status in {"REVIEW", "SKIP"}:
            if value:
                _finding(
                    findings,
                    key,
                    "WARN",
                    "JSON_INVALID",
                    f"{status} 的 zh_meme 应为空",
                    actual=value,
                )
        else:
            _finding(
                findings,
                key,
                "ERROR",
                "JSON_INVALID",
                f"未知 status：{status!r}",
            )
        check_evidence(key, candidate, known_keys, findings)

    findings.extend(
        validate_values(
            values,
            zh_cn,
            {},
            known_keys=known_keys,
            en_us=en_us,
            glossary_entries=glossary_entries,
        )
    )
    return findings


def check_main_corpus(
    main: dict[str, str],
    zh_cn: dict[str, str],
    *,
    duplicates: list[str] | None = None,
    en_us: dict[str, str] | None = None,
    glossary_entries: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for key in duplicates or []:
        _finding(
            findings,
            key,
            "ERROR",
            "JSON_INVALID",
            "JSON 中存在重复键（解析器会静默保留最后一个）",
        )
    for key, value in main.items():
        if not isinstance(value, str):
            _finding(
                findings,
                key,
                "ERROR",
                "JSON_INVALID",
                f"值不是字符串：{type(value).__name__}",
            )
            continue
        official = zh_cn.get(key)
        if official is None:
            continue
        check_placeholders(key, value, official, findings)
        check_format_codes(key, value, official, findings)
        check_newlines(key, value, official, findings)
        check_whitespace(key, value, official, findings)
        check_length(key, value, official, findings)
    term_evidence = build_term_evidence(main, zh_cn)
    for key, value in main.items():
        if key in zh_cn and isinstance(value, str):
            check_terms(key, value, findings, term_evidence)
    check_glossary(
        [{"key": key, "value": value} for key, value in main.items() if isinstance(value, str)],
        en_us or {},
        glossary_entries,
        findings,
    )
    return findings


def summarize(findings: list[dict[str, Any]]) -> dict[str, int]:
    counts = Counter(str(f["severity"]) for f in findings)
    return {
        "errors": counts.get("ERROR", 0),
        "warnings": counts.get("WARN", 0),
        "infos": counts.get("INFO", 0),
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(
        description="确定性校验：占位符/§/换行/长度/术语/键集合/证据"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument(
        "--corpus",
        action="store_true",
        help="审计当前 zh_meme.json（用目标 zh_cn 做基线），而不是候选/评审值",
    )
    parser.add_argument(
        "--rework",
        action="store_true",
        help="校验回炉产物（rework-review.csv / term_revisions.json）",
    )
    parser.add_argument(
        "--candidates",
        action="store_true",
        help="强制校验 candidates.jsonl（生成阶段之后、评审之前用）",
    )
    parser.add_argument(
        "--quiet", action="store_true", help="只打印一行摘要"
    )
    parser.add_argument(
        "--no-glossary",
        action="store_true",
        help="跳过 glossary.json 的术语约束（只用于诊断）",
    )
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    manifest = read_json(run_dir / "manifest.json", default={}) or {}
    target = str(manifest.get("target") or run_dir.name)
    vanilla = ensure_vanilla(target, verbose=False)
    zh_cn = vanilla["zh_cn"]
    main_data = load_main()
    known_keys = set(main_data) | set(zh_cn)
    en_us = vanilla.get("en_us") or {}
    glossary_entries = (
        [] if args.no_glossary else glossary_approved(load_glossary_data())
    )

    if args.rework:
        from rework import validate_rework  # local import avoids cycles

        findings = validate_rework(run_dir, zh_cn, main_data)
        mode = "rework"
    elif args.corpus:
        duplicates: list[str] = []
        try:
            from common import MAIN_JSON, read_json_strict

            corpus, duplicates = read_json_strict(MAIN_JSON)
            main_data = {str(k): str(v) for k, v in corpus.items()}
        except Exception:  # noqa: BLE001 - fall back to the already loaded dict
            pass
        findings = check_main_corpus(
            main_data,
            zh_cn,
            duplicates=duplicates,
            en_us=en_us,
            glossary_entries=glossary_entries,
        )
        mode = "corpus"
    else:
        review_path = run_dir / "review.csv"
        if args.candidates:
            candidates = read_candidates(run_dir / "candidates.jsonl")
            if not candidates:
                raise CliError(
                    f"缺少 candidates.jsonl：{run_dir}",
                    ExitCode.ERROR,
                    code="RUN_NOT_FOUND",
                    next_command=f"python scripts/generate.py runs/{target}",
                )
            findings = check_candidate_dataset(
                candidates,
                read_json(run_dir / "diff.json", default={}) or {},
                zh_cn,
                known_keys=known_keys,
                en_us=en_us,
                glossary_entries=glossary_entries,
            )
            mode = "candidates"
        elif review_path.exists():
            rows = read_review(review_path)
            values: list[dict[str, Any]] = []
            for row in rows:
                decision = (row.get("decision") or "").strip()
                status = (row.get("status") or "").strip()
                if decision not in {"accepted", "edited"} or status == "SKIP":
                    continue
                value = (row.get("final_zh_meme") or row.get("proposed") or "").strip()
                if not value and status == "KEEP":
                    value = (row.get("zh_cn") or "").strip()
                if value:
                    values.append({"key": row["key"], "value": value})
            findings = validate_values(
                values,
                zh_cn,
                main_data,
                known_keys=known_keys,
                en_us=en_us,
                glossary_entries=glossary_entries,
            )
            candidates = read_candidates(run_dir / "candidates.jsonl")
            findings.extend(
                check_candidate_dataset(
                    candidates,
                    read_json(run_dir / "diff.json", default={}) or {},
                    zh_cn,
                    known_keys=known_keys,
                    en_us=en_us,
                    glossary_entries=glossary_entries,
                )
            )
            mode = "review"
        else:
            candidates = read_candidates(run_dir / "candidates.jsonl")
            if not candidates:
                raise CliError(
                    f"缺少 candidates.jsonl：{run_dir}",
                    ExitCode.ERROR,
                    code="RUN_NOT_FOUND",
                    next_command=f"python scripts/generate.py runs/{target}",
                )
            findings = check_candidate_dataset(
                candidates,
                read_json(run_dir / "diff.json", default={}) or {},
                zh_cn,
                known_keys=known_keys,
                en_us=en_us,
                glossary_entries=glossary_entries,
            )
            mode = "candidates"

    findings.sort(
        key=lambda f: (
            SEVERITY_ORDER.get(str(f["severity"]), 9),
            str(f.get("key") or ""),
            str(f.get("code") or ""),
        )
    )
    summary = summarize(findings)
    report = {
        "schema": 1,
        "target": target,
        "mode": mode,
        "generated_at": now_iso(),
        "summary": summary,
        "findings": findings,
    }
    if args.rework:
        output = run_dir / "validation-rework.json"
    elif mode == "corpus":
        output = run_dir / "validation-corpus.json"
    else:
        output = run_dir / "validation.json"
    write_json_atomic(output, report, indent=2)

    # Corpus/rework passes are diagnostics; they must not overwrite the run's
    # canonical validation.json / progress state.
    if mode in {"candidates", "review"}:
        progress = load_progress(run_dir, target)
        mark_stage(run_dir, progress, "validate", "done", summary=summary, mode=mode)
        save_progress(run_dir, progress)

    if not args.quiet:
        stage_three_lines(
            f"确定性校验（{mode}）→ {pretty_relative(output)}",
            (
                f"ERROR {summary['errors']} / WARN {summary['warnings']} / "
                f"INFO {summary['infos']}"
            ),
            (
                f"python scripts/review.py build runs/{target}"
                if mode == "candidates"
                else f"python scripts/review.py status"
            ),
        )
    if summary["errors"]:
        raise CliError(
            f"校验发现 {summary['errors']} 个 ERROR",
            ExitCode.VALIDATION_ERROR,
            code="VALIDATION_ERROR",
            detail=(
                "第一条：" + str(findings[0].get("message"))
                if findings
                else None
            ),
            next_command=(
                f"python -c \"import json;print(json.load(open('{pretty_relative(output)}'))['findings'][:3])\""
            ),
        )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
