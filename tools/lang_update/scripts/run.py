#!/usr/bin/env python3
"""One-command entry point with resume, budget and stage diagnostics.

    python scripts/run.py 26.4-rc-1                 # through review
    python scripts/run.py 26.4-rc-1 --until diff
    python scripts/run.py 26.4-rc-1 --until apply   # refuses if pending > 0
    python scripts/run.py 26.4-rc-1 --until ship    # apply + node preset_build.js
    python scripts/run.py 26.4-rc-1 --explain
    python scripts/run.py 26.4-rc-1 --rollback-to generate --yes
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

from common import (
    LLM_CACHE,
    REPO_ROOT,
    SCRIPTS_DIR,
    CliError,
    ExitCode,
    STAGES,
    cli,
    ensure_tool_dependencies,
    ensure_vanilla,
    load_progress,
    pretty_relative,
    read_json,
    read_review,
    require_run_dir,
    reset_stages_from,
    resolve_run_dir,
    run_dir_for,
    save_progress,
    stage_is_done,
    stage_three_lines,
    validate_version_name,
    version_entry,
    version_from_run_dir,
    write_json_atomic,
)

STAGE_COMMANDS = {
    "generate": "python scripts/generate.py runs/{version}",
    "validate": "python scripts/validate.py runs/{version}",
    "review": "python scripts/review.py build runs/{version}",
}


ROLLBACK_PATTERNS = {
    "generate": ["candidates.jsonl"],
    "validate": ["validation.json"],
    "review": [
        "review.csv",
        "review_summary.json",
        "review_summary.md",
        "sheet.html",
        "sheet-*.html",
        "sheet-*.png",
        "review.csv.*",
    ],
}
DOWNSTREAM_ARTIFACTS = [
    "decisions.json",
    "apply-report.md",
    "audit-report.md",
    "affected.json",
    "term_revisions.json",
    "rework-review.csv",
    "rework-*.json",
]


def rollback(version: str, to: str, *, yes: bool) -> int:
    """Remove artifacts from ``to`` and later, then mark those stages pending.

    Only stages up to ``review`` are allowed: rolling back ``apply`` would need
    to revert the main language file, which this command deliberately does not
    guess.
    """

    run_dir = require_run_dir(version)
    names = list(STAGES)
    start = names.index(to)
    targets: list[Path] = []
    for stage in names[start:]:
        for pattern in ROLLBACK_PATTERNS.get(stage, []):
            targets.extend(run_dir.glob(pattern))
    for pattern in DOWNSTREAM_ARTIFACTS:
        targets.extend(run_dir.glob(pattern))
    targets = sorted({path for path in targets if path.is_file()})
    cache_files: list[Path] = []
    if start <= names.index("generate"):
        for path in LLM_CACHE.glob("*/*.json"):
            data = read_json(path, default=None)
            if isinstance(data, dict) and str(data.get("target") or "") == version:
                cache_files.append(path)

    print(f"回滚 {version} 到 {to} 之前（{to} 及之后都会失效）")
    for path in targets:
        print(f"  删除 {pretty_relative(path)}")
    for path in cache_files:
        print(f"  删除 {pretty_relative(path)}")
    if not targets and not cache_files:
        print("  没有需要删除的产物")
    if not yes:
        print("dry-run：未删除任何文件；确认后加 --yes。")
        return ExitCode.OK

    for path in targets:
        path.unlink(missing_ok=True)
    for path in cache_files:
        path.unlink(missing_ok=True)
    progress = load_progress(run_dir, version)
    for stage in names[start:]:
        (progress.get("stages") or {}).pop(stage, None)
    progress["last_rollback"] = {
        "at": __import__("datetime").datetime.now().astimezone().isoformat(timespec="seconds"),
        "to": to,
        "removed_stages": names[start:],
    }
    save_progress(run_dir, progress)
    print(f"✔ 已回滚：{len(targets)} 个产物、{len(cache_files)} 个缓存")
    command = STAGE_COMMANDS.get(to, "python scripts/run.py {version}").format(
        version=version
    )
    print(f"  下一步    {command}")
    return ExitCode.OK


UNTIL_STAGES = {
    "diff": ["prepare", "diff"],
    "review": [
        "prepare",
        "diff",
        "retrieve",
        "generate",
        "validate",
        "review",
    ],
    "apply": [
        "prepare",
        "diff",
        "retrieve",
        "generate",
        "validate",
        "review",
        "finalize",
        "apply",
    ],
    "ship": [
        "prepare",
        "diff",
        "retrieve",
        "generate",
        "validate",
        "review",
        "finalize",
        "apply",
        "audit",
        "ship",
    ],
}


def _run_script(
    script: str,
    script_args: list[str],
    *,
    allow: tuple[int, ...] = (),
    description: str | None = None,
) -> int:
    command = [sys.executable, str(SCRIPTS_DIR / script)] + script_args
    if description:
        print(f"\n▶ {description}")
    result = subprocess.run(command, cwd=str(SCRIPTS_DIR.parent))
    if result.returncode not in (ExitCode.OK, *allow):
        raise CliError(
            f"阶段脚本失败：{script}（退出码 {result.returncode}）",
            result.returncode if result.returncode in range(1, 8) else ExitCode.ERROR,
            code="STAGE_FAILED",
            next_command=f"python scripts/{script} " + " ".join(script_args),
        )
    return result.returncode


def _stage_fresh(run_dir: Path, progress: dict, stage: str) -> bool:
    if not stage_is_done(run_dir, progress, stage):
        return False
    if stage == "finalize":
        decisions = run_dir / "decisions.json"
        review = run_dir / "review.csv"
        return decisions.exists() and (
            not review.exists() or decisions.stat().st_mtime >= review.stat().st_mtime
        )
    if stage == "apply":
        report = run_dir / "apply-report.md"
        decisions = run_dir / "decisions.json"
        return report.exists() and (
            not decisions.exists() or report.stat().st_mtime >= decisions.stat().st_mtime
        )
    return True


def _pending_counts(run_dir: Path) -> tuple[int, int]:
    if not (run_dir / "review.csv").exists():
        return 0, 0
    pending = rework = 0
    for row in read_review(run_dir / "review.csv"):
        decision = row.get("decision") or "pending"
        if decision == "pending":
            pending += 1
        elif decision == "rework":
            rework += 1
    return pending, rework


def explain(version: str | None) -> None:
    run_dir = resolve_run_dir(version) if version else None
    if run_dir is None or not (run_dir / "manifest.json").exists():
        print("还没有运行记录。")
        print("下一步    python scripts/run.py <version>")
        print("看差异    python scripts/run.py <version> --until diff")
        return

    target = version_from_run_dir(run_dir)
    manifest = read_json(run_dir / "manifest.json", default={}) or {}
    progress = load_progress(run_dir, target)
    print(f"{target}：{pretty_relative(run_dir)}")
    counts = manifest.get("counts") or {}
    if counts:
        print(
            "差异      "
            f"new {counts.get('new')} / changed_zh {counts.get('changed_zh') if counts.get('changed_zh') is not None else 'unknown'} "
            f"({counts.get('changed_zh_status')}) / changed_en {counts.get('changed_en')} / "
            f"removed {counts.get('removed')} / en_only {counts.get('en_only')}"
        )
    for stage in STAGES:
        entry = (progress.get("stages") or {}).get(stage) or {}
        state = entry.get("state") or "pending"
        extra = ""
        if stage == "generate" and entry.get("batches_total"):
            extra = f" ({entry.get('batches_done', 0)}/{entry['batches_total']} 批)"
        print(f"  {stage:<9} {state}{extra}")

    pending, rework = _pending_counts(run_dir)
    if pending or rework:
        print(f"待裁决    pending {pending} / rework {rework}")
        print("下一步    python scripts/review.py list --pending-only")
        return

    states = {stage: ((progress.get("stages") or {}).get(stage) or {}).get("state") for stage in STAGES}
    next_stage = next((stage for stage in STAGES if states.get(stage) != "done"), "ship")
    commands = {
        "prepare": f"python scripts/run.py {target}",
        "diff": f"python scripts/diff.py runs/{target}",
        "retrieve": f"python scripts/retrieve.py runs/{target}",
        "generate": f"python scripts/generate.py runs/{target}",
        "validate": f"python scripts/validate.py runs/{target}",
        "review": f"python scripts/review.py build runs/{target}",
        "finalize": f"python scripts/finalize_review.py runs/{target}",
        "apply": f"python scripts/apply.py runs/{target} --write",
        "audit": f"python scripts/audit.py runs/{target}",
        "ship": "node preset_build.js",
    }
    print(f"下一步    {commands.get(next_stage, f'python scripts/run.py {target}')}")
    if next_stage in {"apply", "audit", "ship"}:
        print(f"或一键    python scripts/run.py {target} --until {next_stage}")


def plan(version: str, until: str) -> None:
    stages = UNTIL_STAGES[until]
    print(f"计划：{version} → " + " → ".join(stages))
    print("模式：dry-run（不写盘、不调用模型）")
    print(f"执行：python scripts/run.py {version} --until {until}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="一键语言更新：抓取 → 差异 → 证据 → 生成 → 校验 → 评审 → 应用"
    )
    parser.add_argument("version", nargs="?", help="目标 Minecraft 版本")
    parser.add_argument(
        "--until",
        choices=["diff", "review", "apply", "ship"],
        default="review",
        help="跑到哪个阶段（默认 review）",
    )
    parser.add_argument(
        "--resume",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="断点续跑（默认开）",
    )
    parser.add_argument("--dry-run", action="store_true", help="只打印计划，不写盘")
    parser.add_argument("--explain", action="store_true", help="解读当前进度与下一步")
    parser.add_argument(
        "--rollback-to",
        choices=["generate", "validate", "review"],
        default=None,
        help="回滚到某阶段之前：删除该阶段及之后的产物（默认 dry-run）",
    )
    parser.add_argument(
        "--yes",
        action="store_true",
        help="配合 --rollback-to 实际执行删除",
    )
    parser.add_argument("--max-cost", type=float, default=None, help="生成阶段硬成本上限（USD）")
    parser.add_argument("--base", default=None, help="基线版本（默认自动取上一个 release）")
    parser.add_argument(
        "--provider",
        default=None,
        choices=["auto", "openai", "offline", "heuristic"],
        help="候选生成来源（默认 auto）",
    )
    parser.add_argument("--model", default=None, help="模型 ID")
    parser.add_argument(
        "--candidates-from",
        default=None,
        help="导入外部 candidates JSONL（DSH workflow / 手工）",
    )
    parser.add_argument("--no-cache", action="store_true", help="忽略 LLM 批次缓存")
    parser.add_argument(
        "--retries", type=int, default=None, help="单批失败重试次数（默认取配置/3）"
    )
    args = parser.parse_args()

    ensure_tool_dependencies()
    if args.rollback_to:
        if not args.version:
            parser.error("--rollback-to 需要 <version>")
        return rollback(
            validate_version_name(args.version), args.rollback_to, yes=args.yes
        )
    if args.explain:
        explain(args.version)
        return ExitCode.OK
    if not args.version:
        parser.error("需要 <version>（--explain 时可以省略）")
    version = validate_version_name(args.version)
    if not args.dry_run:
        version_entry(version)

    if args.dry_run:
        plan(version, args.until)
        return ExitCode.OK

    run_dir = run_dir_for(version)
    run_arg = f"runs/{version}"
    stages = UNTIL_STAGES[args.until]
    deferred_code = ExitCode.OK
    validation_errors = 0

    force_generate = bool(
        args.provider or args.model or args.candidates_from or args.no_cache
    )
    for stage in stages:
        progress = load_progress(run_dir, version)
        skip = args.resume and _stage_fresh(run_dir, progress, stage)
        if stage == "generate" and force_generate:
            skip = False
        if stage == "prepare" and args.base:
            skip = False
        if skip:
            print(f"↷ 跳过 {stage}（已完成）")
            continue

        # If a stage is recomputed, everything downstream is stale.
        position = STAGES.index(stage)
        if position + 1 < len(STAGES):
            reset_stages_from(progress, STAGES[position + 1])
            save_progress(run_dir, progress)

        if stage == "prepare":
            script_args = [version]
            if args.base:
                script_args += ["--base", args.base]
            _run_script("prepare.py", script_args)
        elif stage == "diff":
            _run_script("diff.py", [run_arg])
        elif stage == "retrieve":
            _run_script("retrieve.py", [run_arg])
        elif stage == "generate":
            script_args = [run_arg]
            if args.provider:
                script_args += ["--provider", args.provider]
            if args.model:
                script_args += ["--model", args.model]
            if args.max_cost is not None:
                script_args += ["--max-cost", str(args.max_cost)]
            if args.candidates_from:
                script_args += ["--from-jsonl", args.candidates_from]
            if args.no_cache:
                script_args += ["--no-cache"]
            if args.retries is not None:
                script_args += ["--retries", str(args.retries)]
            _run_script("generate.py", script_args)
        elif stage == "validate":
            code = _run_script("validate.py", [run_arg, "--candidates"], allow=(ExitCode.VALIDATION_ERROR,))
            if code == ExitCode.VALIDATION_ERROR:
                validation_errors = max(validation_errors, 1)
                deferred_code = ExitCode.VALIDATION_ERROR
                print("  ! 校验有 ERROR；仍会生成评审表，但 apply 会被阻断")
        elif stage == "review":
            _run_script("review.py", ["build", run_arg])
        elif stage == "finalize":
            pending, rework = _pending_counts(run_dir)
            if pending or rework:
                print(
                    f"✘ PENDING_REVIEW: 还有 pending {pending} / rework {rework}",
                    file=sys.stderr,
                )
                print("  下一步    python scripts/review.py list --pending-only", file=sys.stderr)
                return ExitCode.PENDING_REVIEW
            progress = load_progress(run_dir, version)
            if args.resume and _stage_fresh(run_dir, progress, "finalize"):
                print("↷ 跳过 finalize（已完成）")
            else:
                _run_script("finalize_review.py", [run_arg])
        elif stage == "apply":
            progress = load_progress(run_dir, version)
            if args.resume and _stage_fresh(run_dir, progress, "apply"):
                print("↷ 跳过 apply（已完成）")
            else:
                _run_script("apply.py", [run_arg, "--write"])
        elif stage == "audit":
            _run_script("audit.py", [run_arg])
        elif stage == "ship":
            node_modules = REPO_ROOT / "node_modules/memepack-builder"
            if not node_modules.exists():
                raise CliError(
                    "构建依赖未安装，无法执行 node preset_build.js",
                    ExitCode.STAGE_NOT_IMPLEMENTED,
                    code="STAGE_NOT_IMPLEMENTED",
                    detail="先运行 pnpm install（或 npm install）",
                    next_command="pnpm install && node preset_build.js",
                )
            print("\n▶ 构建 preset")
            result = subprocess.run(
                ["node", "preset_build.js"],
                cwd=str(REPO_ROOT),
            )
            if result.returncode != 0:
                raise CliError(
                    "node preset_build.js 失败",
                    ExitCode.ERROR,
                    code="BUILD_FAILED",
                    next_command="node preset_build.js",
                )

    progress = load_progress(run_dir, version)
    pending, rework = _pending_counts(run_dir)
    counts = (read_json(run_dir / "manifest.json", default={}) or {}).get("counts") or {}
    if args.until == "review":
        stage_three_lines(
            f"已到评审点 {version}",
            (
                f"new {counts.get('new')} / pending {pending} / rework {rework} / "
                f"校验 ERROR {validation_errors}"
            ),
            "python scripts/review.py summary",
        )
    elif args.until == "apply":
        stage_three_lines(
            f"已应用 {version}",
            f"decisions 已落盘；pending {pending}",
            f"python scripts/audit.py runs/{version}",
        )
    else:
        stage_three_lines(
            f"完成 {version}（--until {args.until}）",
            f"pending {pending} / rework {rework}",
            f"python scripts/run.py {version} --explain",
        )
    return deferred_code


if __name__ == "__main__":
    cli(main)
