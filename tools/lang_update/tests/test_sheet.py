"""Offline sheet + decide tests: rendering, guardrails, staleness, idempotency."""

from __future__ import annotations

import csv
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import review  # noqa: E402
from common import REVIEW_COLUMNS, CliError  # noqa: E402


def _row(key: str, **overrides):
    row = {column: "" for column in REVIEW_COLUMNS}
    row.update(
        {
            "key": key,
            "family": "block",
            "en_us": "X",
            "zh_cn": "官方",
            "proposed": "梗",
            "status": "MODIFY",
            "queue": "A",
            "decision": "pending",
            "confidence": "0.90",
            "flags": "",
            "reviewer": "",
            "notes": "",
        }
    )
    row.update({name: str(value) for name, value in overrides.items()})
    return row


class SheetTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.run = Path(self.tmp.name) / "run"
        self.run.mkdir()
        (self.run / "manifest.json").write_text(
            json.dumps({"schema": 1, "target": "test"}), encoding="utf-8"
        )
        (self.run / "progress.json").write_text(
            json.dumps({"schema": 1, "target": "test", "stages": {}}),
            encoding="utf-8",
        )
        (self.run / "validation.json").write_text(
            json.dumps(
                {
                    "schema": 1,
                    "summary": {"errors": 0, "warnings": 1, "infos": 0},
                    "findings": [
                        {
                            "key": "block.a2",
                            "severity": "WARN",
                            "code": "W_FORMAT",
                            "message": "示例警告",
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.rows = [
            _row("block.a1", zh_cn="官方一", proposed="梗一"),
            _row("block.a2", zh_cn="官方二", proposed=""),
            _row("block.xss", zh_cn="官方三", proposed="</script><b>x</b>"),
            _row("block.rw", decision="rework"),
            _row("block.done", decision="accepted", status="KEEP"),
            _row("block.b1", queue="B"),
            _row("block.b2", queue="B"),
            _row("block.c1", queue="C", decision="accepted", status="KEEP"),
        ]
        self.glossary_path = Path(self.tmp.name) / "glossary.json"
        self._env = mock.patch.dict(
            os.environ, {"LANG_UPDATE_GLOSSARY": str(self.glossary_path)}
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self._write_review(self.rows)
        candidates = [
            {
                "key": "block.b1",
                "status": "MODIFY",
                "confidence": 0.92,
                "evidence_keys": ["block.x", "block.y"],
                "flags": [],
            },
            {
                "key": "block.b2",
                "status": "MODIFY",
                "confidence": 0.92,
                "evidence_keys": [],
                "flags": [],
            },
        ]
        with open(self.run / "candidates.jsonl", "w", encoding="utf-8") as fh:
            for candidate in candidates:
                fh.write(json.dumps(candidate, ensure_ascii=False) + "\n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_review(self, rows) -> None:
        with open(self.run / "review.csv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=REVIEW_COLUMNS, lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)

    def _rows(self):
        with open(self.run / "review.csv", encoding="utf-8", newline="") as fh:
            return list(csv.DictReader(fh))

    def _sheet(self) -> tuple[str, dict]:
        out = self.run / "sheet.html"
        code = review.cmd_sheet(
            SimpleNamespace(run=str(self.run), out=str(out), open=False)
        )
        self.assertEqual(code, 0)
        html = out.read_text(encoding="utf-8")
        match = re.search(
            r'<script id="sheet-data" type="application/json">(.*?)</script>',
            html,
            re.S,
        )
        self.assertIsNotNone(match)
        return html, json.loads(match.group(1))

    def _decide(self, decisions, *, expect_exc=False, **payload_overrides):
        path = self.run / "decisions.json"
        payload = {"schema": 1, "version": "test", "decisions": decisions}
        payload.update(payload_overrides)
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        args = SimpleNamespace(
            run=str(self.run),
            file=str(path),
            dry_run=False,
            reviewer=None,
            json=False,
        )
        if expect_exc:
            with self.assertRaises(CliError) as context:
                review.cmd_decide(args)
            return context.exception
        return review.cmd_decide(args)

    def _expect(self, key: str, row: dict | None = None) -> dict:
        row = row or next(r for r in self.rows if r["key"] == key)
        return {
            "decision": row["decision"],
            "proposed": row["proposed"],
            "zh_cn": row["zh_cn"],
        }

    def test_sheet_includes_open_a_and_b_rows(self) -> None:
        html, payload = self._sheet()
        keys = [item["key"] for item in payload["rows"]]
        self.assertEqual(
            keys,
            ["block.a1", "block.a2", "block.rw", "block.xss", "block.b1", "block.b2"],
        )
        self.assertEqual(payload["stats"]["queues"], {"A": 4, "B": 2})
        self.assertEqual(payload["stats"]["open"], 6)
        self.assertEqual(payload["stats"]["editable"], 5)
        self.assertEqual(payload["stats"]["locked"], 1)
        self.assertNotIn("block.done", keys)
        self.assertNotIn("block.c1", keys)
        # Translation text must never close the data script tag.
        self.assertNotIn("</script><b>x</b>", html)
        self.assertEqual(html.count("</script>"), 2)
        # The template placeholder must be substituted exactly once.
        self.assertNotIn("__SHEET_DATA__", html)
        self.assertEqual(html.count('"schema":1'), 1)

    def test_sheet_payload_suggestions_and_findings(self) -> None:
        _, payload = self._sheet()
        by_key = {item["key"]: item for item in payload["rows"]}
        self.assertEqual(by_key["block.a1"]["suggestion"], {"action": "candidate"})
        self.assertEqual(by_key["block.a2"]["suggestion"], {"action": "keep"})
        self.assertIsNone(by_key["block.rw"]["suggestion"])
        self.assertTrue(by_key["block.rw"]["locked"])
        self.assertEqual(by_key["block.rw"]["reason"], "已回炉")
        self.assertEqual(by_key["block.a2"]["reason"], "校验 W_FORMAT")
        self.assertEqual(by_key["block.a2"]["findings"][0]["code"], "W_FORMAT")
        self.assertEqual(by_key["block.b1"]["reason"], "")
        self.assertEqual(payload["stats"]["hint"], 3)

    def test_decide_applies_keep_value_and_reject(self) -> None:
        code = self._decide(
            [
                {
                    "key": "block.a1",
                    "action": "value",
                    "value": "新梗",
                    "notes": "理由 A",
                    "expect": self._expect("block.a1"),
                },
                {
                    "key": "block.a2",
                    "action": "keep",
                    "notes": "理由 B",
                    "expect": self._expect("block.a2"),
                },
                {
                    "key": "block.xss",
                    "action": "reject",
                    "feedback": "保留官方",
                    "expect": self._expect("block.xss"),
                },
            ]
        )
        self.assertEqual(code, 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.a1"]["decision"], "edited")
        self.assertEqual(rows["block.a1"]["final_zh_meme"], "新梗")
        self.assertIn("理由 A", rows["block.a1"]["notes"])
        self.assertEqual(rows["block.a2"]["decision"], "accepted")
        self.assertEqual(rows["block.a2"]["status"], "KEEP")
        self.assertIn("理由 B", rows["block.a2"]["notes"])
        self.assertEqual(rows["block.xss"]["decision"], "rejected")
        self.assertEqual(rows["block.xss"]["feedback"], "保留官方")
        summary = json.loads(
            (self.run / "review_summary.json").read_text(encoding="utf-8")
        )
        self.assertEqual(summary["totals"]["rejected"], 1)

    def test_decide_is_idempotent(self) -> None:
        decisions = [
            {
                "key": "block.a1",
                "action": "value",
                "value": "新梗",
                "expect": self._expect("block.a1"),
            },
            {
                "key": "block.a2",
                "action": "keep",
                "expect": self._expect("block.a2"),
            },
        ]
        self.assertEqual(self._decide(decisions), 0)
        first = (self.run / "review.csv").read_bytes()
        self.assertEqual(self._decide(decisions), 0)
        self.assertEqual((self.run / "review.csv").read_bytes(), first)

    def test_decide_rejects_stale_snapshot(self) -> None:
        code = self._decide(
            [
                {
                    "key": "block.a1",
                    "action": "value",
                    "value": "新梗",
                    "expect": {
                        "decision": "pending",
                        "proposed": "旧候选",
                        "zh_cn": "官方一",
                    },
                }
            ]
        )
        self.assertEqual(code, 1)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.a1"]["decision"], "pending")

    def test_decide_applies_b_queue_with_guardrails(self) -> None:
        code = self._decide(
            [
                {
                    "key": "block.b1",
                    "action": "value",
                    "value": "新梗",
                    "expect": self._expect("block.b1"),
                }
            ]
        )
        self.assertEqual(code, 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.b1"]["decision"], "edited")
        self.assertEqual(rows["block.b1"]["final_zh_meme"], "新梗")

    def test_decide_applies_explicit_b_even_with_weak_candidate(self) -> None:
        # decide 应用的是人工明确选择，不再套用批量护栏；护栏只属于 accept --family。
        code = self._decide(
            [
                {
                    "key": "block.b2",
                    "action": "value",
                    "value": "新梗",
                    "expect": self._expect("block.b2"),
                }
            ]
        )
        self.assertEqual(code, 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.b2"]["decision"], "edited")

    def test_decide_skips_legacy_accepted_c_row(self) -> None:
        code = self._decide(
            [
                {
                    "key": "block.c1",
                    "action": "keep",
                    "expect": self._expect("block.c1"),
                }
            ]
        )
        self.assertEqual(code, 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.c1"]["decision"], "accepted")

    def test_decide_refuses_to_overwrite_decided_row(self) -> None:
        code = self._decide(
            [
                {
                    "key": "block.done",
                    "action": "value",
                    "value": "另一版",
                }
            ]
        )
        self.assertEqual(code, 1)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.done"]["final_zh_meme"], "")

    def test_decide_dry_run_does_not_write(self) -> None:
        path = self.run / "decisions.json"
        path.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "version": "test",
                    "decisions": [
                        {
                            "key": "block.a1",
                            "action": "value",
                            "value": "新梗",
                            "expect": self._expect("block.a1"),
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        before = (self.run / "review.csv").read_bytes()
        code = review.cmd_decide(
            SimpleNamespace(
                run=str(self.run),
                file=str(path),
                dry_run=True,
                reviewer=None,
                json=False,
            )
        )
        self.assertEqual(code, 0)
        self.assertEqual((self.run / "review.csv").read_bytes(), before)

    def test_decide_partial_failure_still_applies_valid_rows(self) -> None:
        code = self._decide(
            [
                {"key": "block.nope", "action": "keep"},
                {
                    "key": "block.a2",
                    "action": "keep",
                    "expect": self._expect("block.a2"),
                },
            ]
        )
        self.assertEqual(code, 1)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.a2"]["decision"], "accepted")

    def test_decide_version_mismatch_raises(self) -> None:
        error = self._decide(
            [
                {
                    "key": "block.a1",
                    "action": "value",
                    "value": "新梗",
                }
            ],
            expect_exc=True,
            version="26.5",
        )
        self.assertEqual(error.code, "VERSION_MISMATCH")

    def test_decide_missing_file_raises(self) -> None:
        with self.assertRaises(CliError) as context:
            review.cmd_decide(
                SimpleNamespace(
                    run=str(self.run),
                    file=str(self.run / "missing.json"),
                    dry_run=False,
                    reviewer=None,
                    json=False,
                )
            )
        self.assertEqual(context.exception.code, "DECISIONS_MISSING")


    # --- 倒查 / corrections / glossary ------------------------------------

    def _decide_payload(self, *, corrections=None, glossary=None, expect_exc=False):
        path = self.run / "decisions.json"
        payload = {
            "schema": 1,
            "version": "test",
            "decisions": [],
            "corrections": corrections or [],
            "glossary": glossary or [],
        }
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        args = SimpleNamespace(
            run=str(self.run),
            file=str(path),
            dry_run=False,
            reviewer=None,
            json=False,
        )
        if expect_exc:
            with self.assertRaises(CliError) as context:
                review.cmd_decide(args)
            return context.exception
        return review.cmd_decide(args)

    def test_sheet_includes_existing_main_and_decided(self) -> None:
        _, payload = self._sheet()
        by_key = {item["key"]: item for item in payload["existing"]}
        # Decided row from this run.
        self.assertEqual(by_key["block.done"]["origin"], "review")
        self.assertEqual(by_key["block.done"]["decision"], "accepted")
        # Shipped main file.
        self.assertIn("block.minecraft.packed_ice", by_key)
        self.assertEqual(by_key["block.minecraft.packed_ice"]["origin"], "main")
        self.assertEqual(by_key["block.minecraft.packed_ice"]["value"], "商 品 冰")
        self.assertEqual(payload["stats"]["existing_decided"], 3)
        # Keys that exist only in an overlay are listed but read-only.
        self.assertTrue(any(item["origin"] == "sfc" and item["locked"]
                            for item in payload["existing"]))

    def test_sheet_marks_glossary_violations(self) -> None:
        # A glossary entry in the temp file applies to the shipped main file.
        self.glossary_path.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "entries": [
                        {
                            "id": "packed-ice",
                            "en_us": "Packed Ice",
                            "zh_cn": "浮冰",
                            "zh_meme": "商 品 冰",
                            "status": "approved",
                            "severity": "error",
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        rows = self.rows + [
            _row(
                "block.minecraft.packed_ice_bricks",
                en_us="Packed Ice Bricks",
                zh_cn="浮冰砖",
                proposed="浮冰砖",
                status="KEEP",
            )
        ]
        self._write_review(rows)
        _, payload = self._sheet()
        by_key = {item["key"]: item for item in payload["rows"]}
        hit = by_key["block.minecraft.packed_ice_bricks"]["glossary"][0]
        self.assertEqual(hit["zh_meme"], "商 品 冰")
        self.assertEqual(hit["fix"], "商 品 冰砖")

    def test_decide_applies_correction_to_main_key(self) -> None:
        code = self._decide_payload(
            corrections=[
                {
                    "key": "block.minecraft.packed_ice",
                    "action": "value",
                    "value": "商 品 冰砖",
                    "notes": "倒查测试",
                    "expect": {
                        "decision": "",
                        "value": "商 品 冰",
                        "zh_cn": "",
                    },
                }
            ]
        )
        self.assertEqual(code, 0)
        rows = {row["key"]: row for row in self._rows()}
        row = rows["block.minecraft.packed_ice"]
        self.assertEqual(row["decision"], "edited")
        self.assertEqual(row["status"], "MODIFY")
        self.assertEqual(row["final_zh_meme"], "商 品 冰砖")
        self.assertIn("倒查修正", row["notes"])

    def test_decide_correction_is_idempotent(self) -> None:
        item = {
            "key": "block.minecraft.packed_ice",
            "action": "value",
            "value": "商 品 冰砖",
            "expect": {"decision": "", "value": "商 品 冰", "zh_cn": ""},
        }
        self.assertEqual(self._decide_payload(corrections=[item]), 0)
        first = (self.run / "review.csv").read_bytes()
        self.assertEqual(self._decide_payload(corrections=[item]), 0)
        self.assertEqual((self.run / "review.csv").read_bytes(), first)

    def test_decide_stale_correction_does_not_add_row(self) -> None:
        before = len(self._rows())
        code = self._decide_payload(
            corrections=[
                {
                    "key": "block.minecraft.packed_ice",
                    "action": "value",
                    "value": "x",
                    "expect": {"value": "旧值", "decision": ""},
                }
            ]
        )
        self.assertEqual(code, 1)
        self.assertEqual(len(self._rows()), before)

    def test_decide_writes_glossary_drafts(self) -> None:
        code = self._decide_payload(
            glossary=[
                {
                    "en_us": "Blue Ice",
                    "zh_cn": "蓝冰",
                    "zh_meme": "滑 滑 冰",
                    "notes": "测试草案",
                }
            ]
        )
        self.assertEqual(code, 0)
        data = json.loads(self.glossary_path.read_text(encoding="utf-8"))
        self.assertEqual(data["entries"][0]["id"], "blue-ice")
        self.assertEqual(data["entries"][0]["status"], "draft")
        self.assertEqual(data["entries"][0]["en_us"], "Blue Ice")

    def test_build_preserves_backcheck_rows(self) -> None:
        (self.run / "diff.json").write_text(
            json.dumps(
                {
                    "schema": 1,
                    "target": "test",
                    "new": [
                        {"key": row["key"], "family": "block", "en_us": "X", "zh_cn": "官方"}
                        for row in self.rows[:2]
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self._decide_payload(
            corrections=[
                {
                    "key": "block.minecraft.packed_ice",
                    "action": "value",
                    "value": "商 品 冰砖",
                    "expect": {"decision": "", "value": "商 品 冰", "zh_cn": ""},
                }
            ]
        )
        rows, _ = review.build_review_rows(self.run)
        keys = {row["key"] for row in rows}
        self.assertIn("block.minecraft.packed_ice", keys)
        self.assertIn("block.a1", keys)


if __name__ == "__main__":
    unittest.main()
