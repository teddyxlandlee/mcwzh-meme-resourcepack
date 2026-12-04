#!/usr/bin/env python3
"""Parse human feedback into structured intents (never final translations).

    python scripts/parse_feedback.py runs/26.4-rc-1
    python scripts/parse_feedback.py runs/26.4-rc-1 --confirm --reviewer alice

``feedback.jsonl`` keeps the raw comment; ``parsed_feedback.jsonl`` stores the
structured intent with ``confirmed_by_human=false`` by default.  Downstream
rework/apply must not use unconfirmed intents.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path
from typing import Any

from common import (
    CliError,
    ExitCode,
    cli,
    ensure_tool_dependencies,
    now_iso,
    pretty_relative,
    read_jsonl,
    read_review,
    require_run_dir,
    stage_three_lines,
    version_from_run_dir,
    write_jsonl_atomic,
)
from finalize_review import feedback_id_for

VALUE_PATTERNS = [
    re.compile(r"改成\s*[“\"'「]?([^”\"'」,，。；;\n]+)"),
    re.compile(r"改为\s*[“\"'「]?([^”\"'」,，。；;\n]+)"),
    re.compile(r"换成\s*[“\"'「]?([^”\"'」,，。；;\n]+)"),
    re.compile(r"写作\s*[“\"'「]?([^”\"'」,，。；;\n]+)"),
]
TERM_PATTERN = re.compile(
    r"把?\s*[“\"'「]?([^”\"'」,，。；;\s]{1,12})[”\"'」]?\s*"
    r"(?:改成|改为|换成|→|->)\s*"
    r"[“\"'「]?([^”\"'」,，。；;\n]+)"
)
SFC_PATTERN = re.compile(r"(?<![A-Za-z])sfc\s*(?:用|改成|是|:|：)\s*([^,，。；;\n]+)", re.I)
SFW_PATTERN = re.compile(r"(?<![A-Za-z])sfw\s*(?:用|改成|是|:|：)\s*([^,，。；;\n]+)", re.I)
RATIONALE_PATTERN = re.compile(r"(?:理由|因为|考虑到)[：:，,\s]*([^。；;\n]+)")
SUPPLEMENT_PATTERN = re.compile(r"(?:补充|另外|注意|例外)[：:，,\s]*([^。；;\n]+)")
RISK_PATTERNS = {
    "real_person": ("真实人物", "真人", "现实人物"),
    "deceased": ("已故", "去世", "过世"),
    "controversial": ("争议", "舆论"),
    "legal": ("法律", "律师函", "侵权", "合规"),
    "nsfw": ("色情", "NSFW", "R18", "露骨"),
    "nsfc": ("NSFC", "儿童不宜", "血腥", "暴力"),
}


def _clean(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip().strip("“”\"'「」")
    return value or None


def parse_comment(comment: str) -> dict[str, Any]:
    text = (comment or "").strip()
    actions: list[str] = []
    needs: list[str] = []

    final_value = None
    for pattern in VALUE_PATTERNS:
        match = pattern.search(text)
        if match:
            final_value = _clean(match.group(1))
            break

    term = None
    term_match = TERM_PATTERN.search(text)
    if term_match:
        old, new = _clean(term_match.group(1)), _clean(term_match.group(2))
        if old and new:
            term = {"old": old, "new": new}
            actions.append("term_change")

    if term and final_value == term.get("new"):
        # The "改成" belongs to the term change, not to this key's final value.
        final_value = None
        actions = [action for action in actions if action != "edit"]
    if final_value:
        actions.append("edit")

    scope = None
    if re.search(r"全局|所有出现|整个项目|全项目|全仓库", text):
        scope = "global"
        actions.append("scope")
    elif re.search(r"这个族|整个族|前缀|同族|相关字符串", text):
        scope = "family"
        actions.append("scope")
    elif re.search(r"这条|仅这个|单独|只改|这一条|这个键", text):
        scope = "entry"
        actions.append("scope")

    sfc_value = _clean((SFC_PATTERN.search(text) or [None, None])[1]) if SFC_PATTERN.search(text) else None
    sfw_value = _clean((SFW_PATTERN.search(text) or [None, None])[1]) if SFW_PATTERN.search(text) else None
    target_modules = ["main"]
    if sfc_value:
        actions.append("sfc")
        target_modules.append("sfc")
    if sfw_value:
        actions.append("sfw")
        target_modules.append("sfw")

    risk_flags: list[str] = []
    for flag, keywords in RISK_PATTERNS.items():
        if any(keyword in text for keyword in keywords):
            risk_flags.append(flag)
    if risk_flags:
        actions.append("risk")

    if re.search(r"打回|重做|重新想|不行|不好|换一个", text):
        actions.extend(["reject", "rephrase"])
    if re.search(r"保留官方|用官方|先这样|可以接受|接受", text):
        actions.append("accept")

    rationale = _clean((RATIONALE_PATTERN.search(text) or [None, None])[1]) if RATIONALE_PATTERN.search(text) else None
    supplement = _clean((SUPPLEMENT_PATTERN.search(text) or [None, None])[1]) if SUPPLEMENT_PATTERN.search(text) else None

    if not actions:
        needs.append("没有识别出明确动作（edit/reject/term_change/sfc/sfw/scope）")
    if scope is None and final_value and not term:
        # Feedback is attached to one review row; an explicit "改成 X" is a
        # single-entry edit unless the comment asks for a wider scope.
        scope = "entry"
    if scope is None and (term or re.search(r"全局|所有|族", text)):
        needs.append("提到范围但没有明确 scope；请确认 entry/family/term/global")
    if sfc_value is None and re.search(r"\bsfc\b", text, re.I):
        needs.append("提到 sfc 但没有给出值")
    if sfw_value is None and re.search(r"\bsfw\b", text, re.I):
        needs.append("提到 sfw 但没有给出值")
    if term and scope is None:
        needs.append("术语改名未说明范围；默认不传播，请确认")

    # Do not invent a scope: a bare edit is a single-entry edit only because
    # the feedback row itself is attached to one key.
    confidence = 0.8 if actions and not needs else 0.35
    if final_value and not re.search(r"改成|改为|换成|写作", text):
        needs.append("最终值不是明确的“改成 X”句式")

    return {
        "actions": sorted(set(actions)),
        "final_zh_meme": final_value,
        "rationale": rationale,
        "supplement": supplement,
        "term": term,
        "scope": scope,
        "target_modules": target_modules,
        "sfc_value": sfc_value,
        "sfw_value": sfw_value,
        "risk_flags": risk_flags,
        "needs_clarification": needs,
        "confidence": confidence,
    }


def _raw_records(rows: list[dict[str, str]], reviewer_default: str) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for row in rows:
        comment = (row.get("feedback") or "").strip()
        if not comment:
            continue
        records.append(
            {
                "feedback_id": feedback_id_for(row["key"], comment),
                "key": row["key"],
                "source": "review.csv",
                "comment": comment,
                "reviewer": row.get("reviewer") or reviewer_default,
                "timestamp": now_iso(),
            }
        )
    return records


def parse_feedback(
    run_dir: Path,
    *,
    reviewer: str = "human",
    confirm: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    rows = read_review(run_dir / "review.csv")
    raw = _raw_records(rows, reviewer)

    existing = {
        str(record.get("feedback_id")): record
        for record in read_jsonl(run_dir / "parsed_feedback.jsonl")
    }
    parsed: list[dict[str, Any]] = []
    for record in raw:
        previous = existing.get(record["feedback_id"])
        intent = parse_comment(record["comment"])
        confirmed = bool(previous and previous.get("confirmed_by_human"))
        parsed.append(
            {
                "feedback_id": record["feedback_id"],
                "key": record["key"],
                "source": record["source"],
                "comment": record["comment"],
                "parsed": intent,
                "confirmed_by_human": True if confirm else confirmed,
                "reviewer": record["reviewer"],
                "timestamp": record["timestamp"],
            }
        )
    return raw, parsed


def main() -> int:
    parser = argparse.ArgumentParser(
        description="自然语言反馈 -> 结构化意图（结果需人工确认）"
    )
    parser.add_argument("run", help="运行目录（runs/<version>）或版本号")
    parser.add_argument("--reviewer", default="human")
    parser.add_argument(
        "--confirm",
        action="store_true",
        help="把本次所有解析结果标记为已人工确认（谨慎）",
    )
    parser.add_argument("--json", action="store_true", help="打印解析结果")
    args = parser.parse_args()

    ensure_tool_dependencies()
    run_dir = require_run_dir(args.run)
    raw, parsed = parse_feedback(
        run_dir, reviewer=args.reviewer, confirm=args.confirm
    )
    write_jsonl_atomic(run_dir / "feedback.jsonl", raw)
    write_jsonl_atomic(run_dir / "parsed_feedback.jsonl", parsed)

    unconfirmed = sum(1 for record in parsed if not record["confirmed_by_human"])
    ambiguous = sum(
        1
        for record in parsed
        if (record.get("parsed") or {}).get("needs_clarification")
    )
    if args.json:
        import json

        print(json.dumps(parsed, ensure_ascii=False, indent=2))

    target = version_from_run_dir(run_dir)
    stage_three_lines(
        f"解析反馈 {target} → {pretty_relative(run_dir / 'parsed_feedback.jsonl')}",
        f"记录 {len(parsed)} / 未确认 {unconfirmed} / 需要澄清 {ambiguous}",
        (
            "python scripts/rework.py runs/%s --list" % target
            if unconfirmed == 0
            else "python scripts/parse_feedback.py runs/%s --confirm" % target
        ),
    )
    return ExitCode.OK


if __name__ == "__main__":
    cli(main)
