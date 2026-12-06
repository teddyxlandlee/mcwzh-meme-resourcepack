"""Shared core for the ``tools/lang_update`` pipeline.

Everything in this module is deterministic and side-effect free except the
explicit ``write_*`` helpers.  The user-facing workflow and data layout are
documented in ``README.md`` next to this tool.

Run every command from ``tools/lang_update``::

    python scripts/run.py 26.4-rc-1

The module deliberately depends only on the standard library plus ``requests``
(which is already listed in ``requirements.txt``).
"""

from __future__ import annotations

import csv
import difflib
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

try:  # pragma: no cover - requests is a declared dependency
    import requests
except Exception:  # pragma: no cover
    requests = None  # type: ignore[assignment]


# ---------------------------------------------------------------------------
# Constants and paths
# ---------------------------------------------------------------------------

SCHEMA = 1
PROMPT_VERSION = "meme-v1.2"

TOOL_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = TOOL_DIR.parent.parent
SCRIPTS_DIR = TOOL_DIR / "scripts"
DATA_DIR = TOOL_DIR / "data"
STATE_DIR = TOOL_DIR / "state"
WORKSPACE_DIR = TOOL_DIR / "workspace"
RUNS_DIR = TOOL_DIR / "runs"
CACHE_DIR = TOOL_DIR / "cache"
VANILLA_CACHE = CACHE_DIR / "vanilla"
LLM_CACHE = CACHE_DIR / "llm"

MAIN_JSON = REPO_ROOT / "modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json"
SFC_JSON = REPO_ROOT / "modules/lang_sfc/add.json"
SFW_JSON = REPO_ROOT / "modules/lang_sfw/add.json"
GLOSSARY_JSON = TOOL_DIR / "glossary.json"
FILTERS_JSON = STATE_DIR / "filters.json"
CONFIG_JSON = TOOL_DIR / "config.local.json"

VERSION_MANIFEST_URL = (
    "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json"
)

# Exit codes are part of the human interface (see README.md).
class ExitCode:
    OK = 0
    ERROR = 1
    PENDING_REVIEW = 2
    VERSION_NOT_FOUND = 3
    VALIDATION_ERROR = 4
    BUDGET_EXCEEDED = 5
    STAGE_NOT_IMPLEMENTED = 6
    NO_BASE_SNAPSHOT = 7


STAGES: tuple[str, ...] = (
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
)

STAGE_ARTIFACTS: dict[str, tuple[str, ...]] = {
    "prepare": ("manifest.json",),
    "diff": ("diff.json",),
    "retrieve": ("neighbors.jsonl",),
    "generate": ("candidates.jsonl",),
    "validate": ("validation.json",),
    "review": ("review.csv", "review_summary.md"),
    "finalize": ("decisions.json",),
    "apply": ("apply-report.md",),
    "audit": ("audit-report.md",),
    "ship": (),
}

REVIEW_COLUMNS = [
    "key",
    "family",
    "en_us",
    "zh_cn",
    "proposed",
    "status",
    "queue",
    "decision",
    "final_zh_meme",
    "sfc_value",
    "sfw_value",
    "confidence",
    "flags",
    "feedback",
    "term_revision_id",
    "reviewer",
    "notes",
]

REVIEW_QUEUES = ("A", "B", "C")
REVIEW_DECISIONS = ("accepted", "edited", "rejected", "rework", "pending")
CANDIDATE_STATUSES = ("KEEP", "MODIFY", "REVIEW", "SKIP")

RISK_FLAGS = frozenset(
    {
        "real_person",
        "deceased",
        "controversial",
        "legal",
        "nsfw",
        "nsfc",
        "risk",
    }
)
# Flags that mean "a human must look at this even if it is a KEEP".
FORMAT_FLAGS = frozenset(
    {
        "placeholder_risk",
        "format_code",
        "multiline",
        "needs_sfc",
        "needs_sfw",
        "sfc_override",
        "sfw_override",
        "conflict_with_existing",
        "feedback_unconfirmed",
    }
)

BULK_MIN_CONFIDENCE = 0.85
BULK_MIN_EVIDENCE = 2

# Approximate price table (USD / 1M tokens); actual billing may differ.
MODEL_PRICES: dict[str, dict[str, float]] = {
    "deepseek-v4.1-flash": {"input": 0.30, "output": 1.20},
    "deepseek-v4.1-flash-offpeak": {"input": 0.15, "output": 0.60},
    "deepseek-v4.1-pro": {"input": 1.32, "output": 3.96},
    "qwen3.7-flash": {"input": 0.030, "output": 0.130},
    "qwen3-8b": {"input": 0.0, "output": 0.0},
}
DEFAULT_MODEL = "deepseek-v4.1-flash"

# Deterministic term rules used by validate.py.
# Form suffixes used to split ``block.minecraft.<material>_<form>`` keys.
# Longest first so ``_pressure_plate`` wins over ``_plate``.  This list is
# deliberately broader than BLOCK_TERM_RULES: even without a meme term, the
# base name is valuable evidence (``calcite_pillar`` -> ``calcite``).
KNOWN_KEY_SUFFIXES: tuple[str, ...] = tuple(
    sorted(
        {
            "_pressure_plate",
            "_shulker_box",
            "_wall_sign",
            "_candle_cake",
            "_smithing_template",
            "_terracotta",
            "_froglight",
            "_concrete_powder",
            "_dead_bush",
            "_sea_pickle",
            "_glow_lichen",
            "_hanging_sign",
            "_wall_hanging_sign",
            "_infested",
            "_stripped",
            "_polished",
            "_chiseled",
            "_cracked",
            "_mossy",
            "_waxed",
            "_smooth",
            "_cut",
            "_slab",
            "_stairs",
            "_shelf",
            "_button",
            "_trapdoor",
            "_wall",
            "_sign",
            "_log",
            "_wood",
            "_planks",
            "_pillar",
            "_bricks",
            "_brick",
            "_block",
            "_ore",
            "_door",
            "_fence",
            "_gate",
            "_carpet",
            "_pane",
            "_bars",
            "_candle",
            "_chain",
            "_torch",
            "_lantern",
            "_bed",
            "_chest",
            "_barrel",
            "_leaves",
            "_sapling",
            "_flower",
            "_bud",
            "_cluster",
            "_crystal",
            "_rod",
            "_tiles",
            "_tile",
            "_mosaic",
            "_tube",
            "_coral",
            "_fan",
            "_hyphae",
            "_stem",
            "_roots",
            "_sprouts",
            "_vine",
            "_grass",
            "_fern",
            "_bush",
            "_petals",
            "_cactus",
            "_bamboo",
            "_wart",
            "_sculk",
            "_shrieker",
            "_sensor",
            "_vein",
            "_jaw",
            "_spawner",
            "_portal",
            "_frame",
            "_cake",
            "_pumpkin",
            "_melon",
            "_hay",
            "_farmland",
            "_podzol",
            "_mycelium",
            "_gravel",
            "_sand",
            "_clay",
            "_glass",
            "_wool",
            "_template",
        },
        key=len,
        reverse=True,
    )
)

BLOCK_TERM_RULES: dict[str, str] = {
    "_slab": "半砖",
    "_stairs": "楼梯",
    "_shelf": "老虎机",
    "_button": "抱枕",
    "_pressure_plate": "阿姨压一压板",
    "_trapdoor": "陷阱门",
    "_shulker_box": "傻瓜盒子",
    "_wall": "墙",
    "_sign": "搞事牌",
    "_log": "日志",
    "_wood": "树皮",
    "_planks": "木板",
}

# Allowlist for intentional style deviations.  Keep this small and explicit.
ALLOWLIST: dict[str, Any] = {
    "format_code": {"enchantment.level.2"},
    "placeholder_type": {"narration.suggestion", "narration.suggestion.tooltip"},
    "long_text_prefixes": (
        "mco.",
        "options.",
        "advancements.",
        "death.",
        "connect.",
        "disconnect.",
    ),
    "long_text_suffixes": (".tooltip", ".description", ".narration", ".message"),
    "test_strings": ("translation.test.",),
    "legacy_key_prefixes": (
        "achievement.",
        "createWorld.customize.",
        "advMode.",
    ),
    "term_exceptions": set(),
}

DEFAULT_MODELS: list[dict[str, Any]] = [
    {
        "role": "generate",
        "id": DEFAULT_MODEL,
        "route": "tokenplus/deepseek/deepseek-v4.1-flash-1017",
    },
    {
        "role": "adjudicate",
        "id": "qwen3.5-122b-a10b",
        "route": "optional",
        "optional": True,
    },
    {
        "role": "extract_intent",
        "id": "qwen3-8b",
        "route": "siliconflow/Qwen/Qwen3-8B",
        "optional": True,
    },
]


# ---------------------------------------------------------------------------
# Errors and process exit
# ---------------------------------------------------------------------------

class CliError(Exception):
    """An error that is safe to show to a human.

    ``next_command`` should always be a command the user can copy/paste.
    """

    def __init__(
        self,
        message: str,
        exit_code: int = ExitCode.ERROR,
        *,
        code: str | None = None,
        next_command: str | None = None,
        detail: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.exit_code = exit_code
        self.code = code
        self.next_command = next_command
        self.detail = detail

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.message


def error_code_name(code: int) -> str:
    names = {
        ExitCode.ERROR: "ERROR",
        ExitCode.PENDING_REVIEW: "PENDING_REVIEW",
        ExitCode.VERSION_NOT_FOUND: "VERSION_NOT_FOUND",
        ExitCode.VALIDATION_ERROR: "VALIDATION_ERROR",
        ExitCode.BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
        ExitCode.STAGE_NOT_IMPLEMENTED: "STAGE_NOT_IMPLEMENTED",
        ExitCode.NO_BASE_SNAPSHOT: "NO_BASE_SNAPSHOT",
    }
    return names.get(code, "ERROR")


def cli(func) -> None:
    """Run ``func`` and translate :class:`CliError` into the documented exit codes."""

    try:
        code = func()
    except CliError as exc:
        print(f"✘ {error_code_name(exc.exit_code)}: {exc.message}", file=sys.stderr)
        if exc.code:
            print(f"  code     {exc.code}", file=sys.stderr)
        if exc.detail:
            for line in str(exc.detail).splitlines():
                print(f"           {line}", file=sys.stderr)
        if exc.next_command:
            print(f"  下一步    {exc.next_command}", file=sys.stderr)
        code = exc.exit_code
    except KeyboardInterrupt:  # pragma: no cover - interactive
        print("\n中断。重跑同一条命令即可断点续跑。", file=sys.stderr)
        code = ExitCode.ERROR
    sys.exit(int(code) if code is not None else 0)


# ---------------------------------------------------------------------------
# Time / JSON / text I/O
# ---------------------------------------------------------------------------

def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _file_mode(path: Path) -> int:
    try:
        return path.stat().st_mode & 0o777
    except FileNotFoundError:
        return 0o644


def write_text_atomic(path: str | os.PathLike[str], text: str) -> bool:
    """Write ``text`` to ``path`` using tmp-file + rename.

    Returns ``True`` when the file content changed, ``False`` for a no-op.
    """

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.exists() and path.read_text(encoding="utf-8") == text:
            return False
    except (OSError, UnicodeDecodeError):
        pass

    mode = _file_mode(path)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:  # pragma: no cover - race
            pass
        raise
    return True


def write_bytes_atomic(path: str | os.PathLike[str], data: bytes) -> bool:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if path.exists() and path.read_bytes() == data:
            return False
    except OSError:
        pass
    mode = _file_mode(path)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:  # pragma: no cover
            pass
        raise
    return True


def read_text(path: str | os.PathLike[str], default: str | None = None) -> str | None:
    try:
        return Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return default


def read_json(
    path: str | os.PathLike[str],
    default: Any = None,
    *,
    encoding: str = "utf-8",
) -> Any:
    try:
        with open(path, encoding=encoding) as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default
    except json.JSONDecodeError as exc:
        raise CliError(
            f"JSON 解析失败：{path}",
            ExitCode.VALIDATION_ERROR,
            code="JSON_INVALID",
            detail=str(exc),
        ) from exc


def read_json_strict(path: str | os.PathLike[str]) -> tuple[Any, list[str]]:
    """Read JSON and report duplicate object keys (json would silently keep the last)."""

    duplicates: list[str] = []

    def hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        obj: dict[str, Any] = {}
        for key, value in pairs:
            if key in obj:
                duplicates.append(key)
            obj[key] = value
        return obj

    with open(path, encoding="utf-8") as fh:
        data = json.load(fh, object_pairs_hook=hook)
    return data, duplicates


def json_text(
    obj: Any,
    *,
    indent: int | None = 2,
    sort_keys: bool = False,
    trailing_newline: bool = False,
) -> str:
    text = json.dumps(
        obj,
        ensure_ascii=False,
        indent=indent,
        sort_keys=sort_keys,
        separators=(",", ": ") if indent is not None else (",", ":"),
    )
    if trailing_newline:
        text += "\n"
    return text


def write_json_atomic(
    path: str | os.PathLike[str],
    obj: Any,
    *,
    indent: int | None = 2,
    sort_keys: bool = False,
    trailing_newline: bool = False,
) -> bool:
    return write_text_atomic(
        path,
        json_text(
            obj,
            indent=indent,
            sort_keys=sort_keys,
            trailing_newline=trailing_newline,
        ),
    )


def read_jsonl(path: str | os.PathLike[str]) -> list[dict[str, Any]]:
    text = read_text(path)
    if not text:
        return []
    records: list[dict[str, Any]] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError as exc:
            raise CliError(
                f"JSONL 第 {lineno} 行解析失败：{path}",
                ExitCode.VALIDATION_ERROR,
                code="JSON_INVALID",
                detail=str(exc),
            ) from exc
        if not isinstance(record, dict):
            raise CliError(
                f"JSONL 第 {lineno} 行不是对象：{path}",
                ExitCode.VALIDATION_ERROR,
                code="JSON_INVALID",
            )
        records.append(record)
    return records


def write_jsonl_atomic(
    path: str | os.PathLike[str], records: Iterable[Mapping[str, Any]]
) -> bool:
    lines = [json.dumps(dict(r), ensure_ascii=False) for r in records]
    return write_text_atomic(path, "\n".join(lines) + ("\n" if lines else ""))


# ---------------------------------------------------------------------------
# Hashes
# ---------------------------------------------------------------------------

def sha1_bytes(data: bytes) -> str:
    return hashlib.sha1(data).hexdigest()


def sha1_text(text: str) -> str:
    return sha1_bytes(text.encode("utf-8"))


def sha1_file(path: str | os.PathLike[str]) -> str:
    digest = hashlib.sha1()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def batch_key(
    version: str,
    family: str,
    keys: Sequence[str],
    prompt_version: str = PROMPT_VERSION,
    model: str = DEFAULT_MODEL,
    extra: str = "",
) -> str:
    """Cache key for one generation batch.

    ``extra`` carries inputs that change the prompt without changing the key
    set -- currently the hash of the cherry-picked glossary entries.  A term
    change must invalidate the cached response or the model would keep using
    the old terminology.
    """

    payload = "\n".join(
        [
            str(version),
            str(family),
            ",".join(sorted(keys)),
            str(prompt_version),
            str(model),
            str(extra),
        ]
    )
    return sha1_text(payload)[:32]


# ---------------------------------------------------------------------------
# Language data helpers
# ---------------------------------------------------------------------------

def load_main() -> dict[str, str]:
    data = read_json(MAIN_JSON)
    if not isinstance(data, dict):
        raise CliError(
            f"主文件不是 JSON 对象：{MAIN_JSON}",
            ExitCode.VALIDATION_ERROR,
            code="JSON_INVALID",
        )
    return data


def main_text(obj: Mapping[str, str]) -> str:
    # Existing zh_meme.json uses 4 spaces, sorted keys, no trailing newline.
    return json_text(obj, indent=4, sort_keys=True, trailing_newline=False)


def write_main_if_changed(obj: Mapping[str, str]) -> bool:
    return write_text_atomic(MAIN_JSON, main_text(obj))


def cached_vanilla(version: str | None) -> dict[str, dict[str, str]]:
    """Read cached ``en_us`` / ``zh_cn`` without touching the network.

    Many read-only views (review sheet, glossary check, status) must work
    offline; they degrade to empty maps when the version was never fetched.
    """

    result: dict[str, dict[str, str]] = {"en_us": {}, "zh_cn": {}}
    if not version:
        return result
    try:
        version = validate_version_name(version)
    except CliError:
        return result
    for name in ("en_us", "zh_cn"):
        data = read_json(vanilla_dir(version) / f"{name}.json", default=None)
        if isinstance(data, dict):
            result[name] = {str(k): str(v) for k, v in data.items() if isinstance(v, str)}
    return result


def load_filters() -> dict[str, dict[str, str]]:
    filters = read_json(FILTERS_JSON, default={}) or {}
    result: dict[str, dict[str, str]] = {}
    for layer in ("sfc", "sfw"):
        mapping = filters.get(layer, {})
        if not isinstance(mapping, dict):
            raise CliError(
                f"state/filters.json 的 {layer} 不是对象",
                ExitCode.VALIDATION_ERROR,
                code="JSON_INVALID",
            )
        result[layer] = {str(k): str(v) for k, v in mapping.items()}
    return result


def mapped_value(value: str, mapping: Mapping[str, str]) -> str:
    """Apply ``state/filters.json`` in file order (order is meaningful)."""

    for needle, replacement in mapping.items():
        if needle and needle in value:
            value = value.replace(needle, replacement)
    return value


def family_of(key: str) -> str:
    """Stable semantic family used by the three review queues."""

    first = key.split(".", 1)[0]
    aliases = {
        "advancement": "advancements",
        "subtitles": "subtitles",
        "gui": "gui",
        "mco": "mco",
        "realms": "mco",
    }
    return aliases.get(first, first)


def split_slug(key: str) -> tuple[str, str, str]:
    """Return ``(prefix, base, suffix)`` for a translation key.

    ``block.minecraft.calcite_slab`` -> ``("block.minecraft", "calcite", "_slab")``
    """

    parts = key.split(".")
    if len(parts) < 2:
        return "", key, ""
    prefix = ".".join(parts[:-1])
    last = parts[-1]
    for suffix in KNOWN_KEY_SUFFIXES:
        if last.endswith(suffix) and len(last) > len(suffix):
            return prefix, last[: -len(suffix)], suffix
    return prefix, last, ""


def basename_key(key: str) -> str | None:
    prefix, base, suffix = split_slug(key)
    if not prefix or not base:
        return None
    return f"{prefix}.{base}"


def parse_flags(value: str | Iterable[str] | None) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [f.strip() for f in value.split(",") if f.strip()]
    return [str(f).strip() for f in value if str(f).strip()]


def format_flags(flags: Iterable[str] | None) -> str:
    return ",".join(parse_flags(flags))


# ---------------------------------------------------------------------------
# Review CSV
# ---------------------------------------------------------------------------

def read_review(path: str | os.PathLike[str] | None = None) -> list[dict[str, str]]:
    path = Path(path) if path is not None else None
    if path is None:
        raise TypeError("read_review() requires a path")
    text = read_text(path)
    if text is None:
        raise CliError(
            f"评审表不存在：{path}",
            ExitCode.PENDING_REVIEW,
            code="REVIEW_MISSING",
            next_command="python scripts/run.py <version>",
        )
    reader = csv.DictReader(io.StringIO(text, newline=""))
    if reader.fieldnames != REVIEW_COLUMNS:
        raise CliError(
            f"review.csv 列不匹配：{path}",
            ExitCode.VALIDATION_ERROR,
            code="QUEUE_INVALID",
            detail=(
                f"期望 {','.join(REVIEW_COLUMNS)}\n"
                f"实际 {','.join(reader.fieldnames or [])}"
            ),
            next_command="python scripts/run.py <version> --no-resume --until review",
        )
    rows: list[dict[str, str]] = []
    for raw in reader:
        row = {column: (raw.get(column) or "") for column in REVIEW_COLUMNS}
        rows.append(row)
    return rows


def render_review(rows: Sequence[Mapping[str, Any]]) -> str:
    buffer = io.StringIO(newline="")
    writer = csv.DictWriter(
        buffer,
        fieldnames=REVIEW_COLUMNS,
        lineterminator="\n",
        extrasaction="ignore",
    )
    writer.writeheader()
    for row in rows:
        writer.writerow(
            {column: ("" if row.get(column) is None else str(row.get(column, ""))) for column in REVIEW_COLUMNS}
        )
    return buffer.getvalue()


def write_review_if_changed(
    rows: Sequence[Mapping[str, Any]],
    path: str | os.PathLike[str] | None = None,
) -> bool:
    if path is None:
        raise TypeError("write_review_if_changed() requires a path")
    return write_text_atomic(path, render_review(rows))


# ---------------------------------------------------------------------------
# Run directories, manifest and progress
# ---------------------------------------------------------------------------

def validate_version_name(version: str) -> str:
    version = (version or "").strip()
    if not version or version in {".", ".."} or "/" in version or "\\" in version:
        raise CliError(
            f"非法版本号：{version!r}",
            ExitCode.VERSION_NOT_FOUND,
            code="VERSION_NOT_FOUND",
            next_command="python scripts/run.py --explain",
        )
    return version


def run_dir_for(version: str) -> Path:
    return RUNS_DIR / validate_version_name(version)


def resolve_run_dir(value: str | os.PathLike[str]) -> Path:
    """Accept ``26.4-rc-1``, ``runs/26.4-rc-1`` or an absolute run directory."""

    raw = Path(value)
    if raw.is_absolute():
        return raw
    if raw.parts and raw.parts[0] == "runs":
        return (TOOL_DIR / raw).resolve()
    if raw.exists() and raw.is_dir():
        return raw.resolve()
    return (RUNS_DIR / raw.name).resolve()


def require_run_dir(value: str | os.PathLike[str]) -> Path:
    run_dir = resolve_run_dir(value)
    if not (run_dir / "manifest.json").exists() and not (run_dir / "progress.json").exists():
        raise CliError(
            f"找不到运行目录：{run_dir}",
            ExitCode.ERROR,
            code="RUN_NOT_FOUND",
            next_command="python scripts/run.py <version>",
        )
    return run_dir


def version_from_run_dir(run_dir: Path) -> str:
    manifest = read_json(run_dir / "manifest.json", default={}) or {}
    if manifest.get("target"):
        return str(manifest["target"])
    return run_dir.name


def load_progress(run_dir: Path, version: str | None = None) -> dict[str, Any]:
    progress = read_json(run_dir / "progress.json", default=None)
    if not isinstance(progress, dict) or progress.get("schema") != SCHEMA:
        progress = {
            "schema": SCHEMA,
            "target": version or version_from_run_dir(run_dir),
            "stages": {},
            "cost_usd": 0.0,
            "last_error": None,
            "updated_at": now_iso(),
        }
    progress.setdefault("stages", {})
    progress.setdefault("cost_usd", 0.0)
    progress.setdefault("last_error", None)
    if version:
        progress["target"] = version
    return progress


def save_progress(run_dir: Path, progress: dict[str, Any]) -> None:
    progress["updated_at"] = now_iso()
    write_json_atomic(run_dir / "progress.json", progress, indent=2)


def mark_stage(
    run_dir: Path,
    progress: dict[str, Any],
    stage: str,
    state: str,
    **fields: Any,
) -> None:
    entry = progress.setdefault("stages", {}).setdefault(stage, {})
    entry["state"] = state
    entry["updated_at"] = now_iso()
    if state == "done":
        entry["finished_at"] = now_iso()
    if state == "running":
        entry["started_at"] = now_iso()
    if state == "failed":
        progress["last_error"] = fields.get("error") or progress.get("last_error")
    entry.update(fields)
    save_progress(run_dir, progress)


def stage_is_done(
    run_dir: Path,
    progress: Mapping[str, Any],
    stage: str,
    *,
    require_artifacts: bool = True,
) -> bool:
    entry = (progress.get("stages") or {}).get(stage) or {}
    if entry.get("state") != "done":
        return False
    if not require_artifacts:
        return True
    return all((run_dir / name).exists() for name in STAGE_ARTIFACTS.get(stage, ()))


def reset_stages_from(progress: dict[str, Any], stage: str) -> None:
    """Invalidate ``stage`` and everything after it (used when inputs changed)."""

    if stage not in STAGES:
        return
    for name in STAGES[STAGES.index(stage) :]:
        entry = (progress.get("stages") or {}).get(name)
        if entry:
            entry["state"] = "pending"
            entry.pop("finished_at", None)


def stage_three_lines(action: str, numbers: str, next_command: str | None = None) -> None:
    print(f"✔ {action}")
    print(f"  关键数字  {numbers}")
    if next_command:
        print(f"  下一步    {next_command}")


# ---------------------------------------------------------------------------
# Vanilla downloads and caches
# ---------------------------------------------------------------------------

def http_get(url: str, *, timeout: float = 120.0, retries: int = 3):
    if requests is None:  # pragma: no cover - dependency is declared
        raise CliError(
            "缺少 requests 依赖，无法抓取原版语言文件。",
            ExitCode.ERROR,
            next_command=(
                "python -m pip install -r tools/lang_update/requirements.txt"
            ),
        )
    last: Exception | None = None
    for attempt in range(retries + 1):
        try:
            response = requests.get(url, timeout=timeout)
            response.raise_for_status()
            return response
        except Exception as exc:  # noqa: BLE001 - network errors vary
            last = exc
            if attempt < retries:
                time.sleep(min(2 ** attempt, 8))
    raise CliError(
        f"下载失败：{url}",
        ExitCode.ERROR,
        code="NETWORK_ERROR",
        detail=str(last),
        next_command="检查网络后重跑同一条命令（已完成的阶段会断点续跑）",
    )


def _manifest_path() -> Path:
    return VANILLA_CACHE / "version_manifest_v2.json"


def load_version_manifest(*, refresh: bool = False) -> dict[str, Any]:
    path = _manifest_path()
    data = None if refresh else read_json(path, default=None)
    if not isinstance(data, dict) or "versions" not in data:
        response = http_get(VERSION_MANIFEST_URL)
        data = response.json()
        write_json_atomic(path, data, indent=2)
    return data


def version_entry(version: str, *, refresh: bool = False) -> dict[str, Any]:
    manifest = load_version_manifest(refresh=refresh)
    entry = next(
        (v for v in manifest.get("versions", []) if v.get("id") == version),
        None,
    )
    if entry is None and not refresh:
        manifest = load_version_manifest(refresh=True)
        entry = next(
            (v for v in manifest.get("versions", []) if v.get("id") == version),
            None,
        )
    if entry is None:
        ids = [str(v.get("id")) for v in manifest.get("versions", []) if v.get("id")]
        close = difflib.get_close_matches(version, ids, n=8, cutoff=0.3)
        raise CliError(
            f"目标版本不在 Mojang 清单里：{version}",
            ExitCode.VERSION_NOT_FOUND,
            code="VERSION_NOT_FOUND",
            detail=("相近版本：" + ", ".join(close)) if close else None,
            next_command="python scripts/run.py <version>（先确认版本号；不要用 latest 兜底）",
        )
    return entry


def previous_release(version: str) -> str | None:
    manifest = load_version_manifest()
    versions = manifest.get("versions", [])
    index = next(
        (i for i, v in enumerate(versions) if v.get("id") == version), None
    )
    if index is None:
        return None
    for entry in versions[index + 1 :]:
        if entry.get("type") == "release" and entry.get("id") != version:
            return str(entry["id"])
    return None


def vanilla_dir(version: str) -> Path:
    return VANILLA_CACHE / validate_version_name(version)


def _read_cached_json(version: str, name: str) -> tuple[dict[str, str] | None, str | None]:
    path = vanilla_dir(version) / name
    data = read_json(path, default=None)
    if not isinstance(data, dict):
        return None, None
    return {str(k): str(v) for k, v in data.items()}, sha1_file(path)


def ensure_vanilla(
    version: str,
    *,
    refresh: bool = False,
    verbose: bool = True,
) -> dict[str, Any]:
    """Fetch/cache ``en_us`` (client jar) and ``zh_cn`` (asset index).

    Returns a dict with ``en_us``, ``zh_cn``, ``meta`` and the hashes needed by
    ``manifest.json``.  Cached files are reused unless ``refresh`` is set; a
    cached file whose recorded hash does not match is refetched.
    """

    version = validate_version_name(version)
    target_dir = vanilla_dir(version)
    target_dir.mkdir(parents=True, exist_ok=True)

    cache_meta = read_json(target_dir / "cache-meta.json", default=None) or {}
    en_us, en_us_sha1 = _read_cached_json(version, "en_us.json")
    zh_cn, zh_cn_sha1 = _read_cached_json(version, "zh_cn.json")

    if (
        not refresh
        and en_us is not None
        and zh_cn is not None
        and cache_meta.get("en_us_sha1") == en_us_sha1
        and cache_meta.get("zh_cn_sha1") == zh_cn_sha1
    ):
        if verbose:
            print(f"  vanilla 缓存命中：{version}（en_us {len(en_us)} / zh_cn {len(zh_cn)}）")
        return {
            "version": version,
            "en_us": en_us,
            "zh_cn": zh_cn,
            "meta": cache_meta,
            "en_us_sha1": en_us_sha1,
            "zh_cn_sha1": zh_cn_sha1,
            "client_sha1": cache_meta.get("client_sha1"),
            "asset_index": cache_meta.get("asset_index"),
            "cached": True,
        }

    entry = version_entry(version, refresh=False)
    meta = read_json(target_dir / "version-meta.json", default=None)
    if not isinstance(meta, dict) or refresh or not meta.get("downloads"):
        meta = http_get(str(entry["url"])).json()
        write_json_atomic(target_dir / "version-meta.json", meta, indent=2)

    client = meta.get("downloads", {}).get("client", {})
    asset_index = meta.get("assetIndex", {})

    if verbose:
        print(f"  抓取 {version} 的 en_us（client.jar）…")
    jar_response = http_get(str(client["url"]), timeout=300)
    import zipfile

    with zipfile.ZipFile(io.BytesIO(jar_response.content)) as zf:
        with zf.open("assets/minecraft/lang/en_us.json") as fh:
            en_us = json.load(fh)
    en_us = {str(k): str(v) for k, v in en_us.items()}
    write_json_atomic(target_dir / "en_us.json", en_us, indent=0)
    en_us_sha1 = sha1_file(target_dir / "en_us.json")

    if verbose:
        print(f"  抓取 {version} 的 zh_cn（assetIndex {asset_index.get('id')}）…")
    index_response = http_get(str(asset_index["url"]), timeout=120)
    index = index_response.json()
    obj = index.get("objects", {}).get("minecraft/lang/zh_cn.json")
    if not obj:
        raise CliError(
            f"assetIndex 中没有 zh_cn.json：{version}",
            ExitCode.ERROR,
            code="VERSION_NOT_FOUND",
        )
    obj_hash = str(obj["hash"])
    zh_url = (
        f"https://resources.download.minecraft.net/{obj_hash[:2]}/{obj_hash}"
    )
    zh_cn = http_get(zh_url, timeout=120).json()
    zh_cn = {str(k): str(v) for k, v in zh_cn.items()}
    write_json_atomic(target_dir / "zh_cn.json", zh_cn, indent=0)
    zh_cn_sha1 = sha1_file(target_dir / "zh_cn.json")

    cache_meta = {
        "version": version,
        "type": entry.get("type"),
        "release_time": entry.get("releaseTime"),
        "version_meta_url": entry.get("url"),
        "client_sha1": client.get("sha1"),
        "client_size": client.get("size"),
        "asset_index": {
            "id": asset_index.get("id"),
            "sha1": asset_index.get("sha1"),
            "url": asset_index.get("url"),
            "size": asset_index.get("size"),
        },
        "zh_cn_object_sha1": obj_hash,
        "en_us_sha1": en_us_sha1,
        "zh_cn_sha1": zh_cn_sha1,
        "fetched_at": now_iso(),
    }
    write_json_atomic(target_dir / "cache-meta.json", cache_meta, indent=2)

    return {
        "version": version,
        "en_us": en_us,
        "zh_cn": zh_cn,
        "meta": cache_meta,
        "en_us_sha1": en_us_sha1,
        "zh_cn_sha1": zh_cn_sha1,
        "client_sha1": client.get("sha1"),
        "asset_index": asset_index,
        "cached": False,
    }


def pinned_base_zh_cn(base: str) -> tuple[dict[str, str] | None, Path | None]:
    """Return the *pinned* base zh_cn snapshot, if one was archived.

    Only ``data/<base>/zh_cn.json`` counts as pinned.  ``cache/vanilla`` is a
    rolling cache and must not be used to claim historical ``changed_zh``.
    """

    path = DATA_DIR / validate_version_name(base) / "zh_cn.json"
    data = read_json(path, default=None)
    if isinstance(data, dict):
        return {str(k): str(v) for k, v in data.items()}, path
    return None, None


def git_head() -> str | None:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.returncode == 0:
            return result.stdout.strip()
    except Exception:  # noqa: BLE001 - git is optional
        pass
    return None


# ---------------------------------------------------------------------------
# Model configuration / cost
# ---------------------------------------------------------------------------

def load_config() -> dict[str, Any]:
    config = read_json(CONFIG_JSON, default={}) or {}
    if not isinstance(config, dict):
        raise CliError(
            f"配置文件不是对象：{CONFIG_JSON}",
            ExitCode.ERROR,
            code="CONFIG_INVALID",
        )
    return config


def model_settings(
    *,
    provider: str | None = None,
    model: str | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
) -> dict[str, Any]:
    """Resolve generation settings from CLI, ``config.local.json`` and env."""

    config = load_config()
    llm = config.get("llm", {}) if isinstance(config.get("llm"), dict) else {}

    resolved_provider = (
        provider
        or os.environ.get("LANG_UPDATE_PROVIDER")
        or llm.get("provider")
        or config.get("provider")
        or "auto"
    )
    resolved_model = (
        model
        or os.environ.get("LANG_UPDATE_MODEL")
        or llm.get("model")
        or config.get("model")
        or DEFAULT_MODEL
    )
    resolved_base = (
        base_url
        or os.environ.get("LANG_UPDATE_BASE_URL")
        or llm.get("base_url")
        or config.get("base_url")
    )
    resolved_key = (
        api_key
        or os.environ.get("LANG_UPDATE_API_KEY")
        or llm.get("api_key")
        or config.get("api_key")
    )
    return {
        "provider": str(resolved_provider),
        "model": str(resolved_model),
        "base_url": str(resolved_base) if resolved_base else None,
        "api_key": str(resolved_key) if resolved_key else None,
        "timeout": float(
            os.environ.get("LANG_UPDATE_TIMEOUT")
            or llm.get("timeout")
            or 120
        ),
        "retries": int(
            os.environ.get("LANG_UPDATE_MAX_RETRIES")
            or llm.get("max_retries")
            or 3
        ),
        "temperature": float(
            os.environ.get("LANG_UPDATE_TEMPERATURE")
            or llm.get("temperature")
            or 0.7
        ),
    }


def approx_tokens(text: str) -> int:
    """Rough token estimate for cost preview (Chinese ~1 token/char, ASCII ~4)."""

    if not text:
        return 1
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    non_ascii = len(text) - ascii_chars
    return max(1, ascii_chars // 4 + non_ascii)


def estimate_cost(model: str, input_tokens: int, output_tokens: int) -> float:
    price = MODEL_PRICES.get(model, MODEL_PRICES[DEFAULT_MODEL])
    return (
        input_tokens / 1_000_000 * price["input"]
        + output_tokens / 1_000_000 * price["output"]
    )


# ---------------------------------------------------------------------------
# Misc helpers
# ---------------------------------------------------------------------------

def ensure_tool_dependencies() -> None:
    for path in (MAIN_JSON, SFC_JSON, SFW_JSON):
        if not path.exists():
            raise CliError(
                f"找不到语言文件：{path}",
                ExitCode.ERROR,
                code="KEY_MISSING",
                next_command="确认在 mcwzh-meme-resourcepack 仓库内运行",
            )


def chunked(items: Sequence[Any], size: int) -> Iterable[Sequence[Any]]:
    if size <= 0:
        size = 1
    for start in range(0, len(items), size):
        yield items[start : start + size]


def pretty_relative(path: str | os.PathLike[str]) -> str:
    path = Path(path)
    try:
        return str(path.resolve().relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def read_candidates(path: str | os.PathLike[str]) -> list[dict[str, Any]]:
    return read_jsonl(path) if Path(path).exists() else []


def key_of(record: Mapping[str, Any]) -> str:
    return str(record.get("key") or "")


def require_keys(values: Iterable[str], what: str) -> None:
    missing = [v for v in values if not v]
    if missing:
        raise CliError(
            f"{what} 中存在空 key",
            ExitCode.VALIDATION_ERROR,
            code="KEY_MISSING",
        )


def parse_number(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default
