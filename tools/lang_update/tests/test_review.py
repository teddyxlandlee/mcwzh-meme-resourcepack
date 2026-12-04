"""Review-queue tests: guardrails, idempotency, unaccept, summary check."""

from __future__ import annotations

import csv
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import review  # noqa: E402
from common import REVIEW_COLUMNS  # noqa: E402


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
            "queue": "B",
            "decision": "pending",
            "confidence": "0.90",
            "flags": "",
            "reviewer": "",
            "notes": "",
        }
    )
    row.update({key_: str(value) for key_, value in overrides.items()})
    return row


class ReviewTests(unittest.TestCase):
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
        self.rows = [
            _row("block.keep", status="KEEP", proposed="官方"),
            _row("block.modify", status="MODIFY", confidence="0.92"),
            _row("block.lowconf", status="MODIFY", confidence="0.60"),
            _row("block.review", status="REVIEW", queue="A", proposed=""),
            _row("block.risk", status="KEEP", proposed="官方", flags="real_person"),
            _row("block.override", status="MODIFY", sfc_value="严格版"),
            _row(
                "block.human",
                status="KEEP",
                proposed="官方",
                decision="accepted",
                reviewer="alice",
            ),
        ]
        with open(self.run / "review.csv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=REVIEW_COLUMNS, lineterminator="\n")
            writer.writeheader()
            writer.writerows(self.rows)
        candidates = [
            {
                "key": "block.modify",
                "status": "MODIFY",
                "evidence_keys": ["block.a", "block.b"],
                "confidence": 0.92,
            },
            {
                "key": "block.override",
                "status": "MODIFY",
                "evidence_keys": ["block.a", "block.b"],
                "confidence": 0.92,
            },
            {
                "key": "block.lowconf",
                "status": "MODIFY",
                "evidence_keys": ["block.a", "block.b"],
                "confidence": 0.60,
            },
        ]
        with open(self.run / "candidates.jsonl", "w", encoding="utf-8") as fh:
            for candidate in candidates:
                fh.write(json.dumps(candidate, ensure_ascii=False) + "\n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _rows(self):
        with open(self.run / "review.csv", encoding="utf-8", newline="") as fh:
            return list(csv.DictReader(fh))

    def _accept(self, include_modify: bool = False):
        return review.cmd_accept(
            SimpleNamespace(
                run=str(self.run), family="block", include_modify=include_modify
            )
        )

    def test_accept_respects_guardrails(self) -> None:
        self.assertEqual(self._accept(), 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.keep"]["decision"], "accepted")
        self.assertEqual(rows["block.modify"]["decision"], "pending")
        self.assertEqual(rows["block.lowconf"]["decision"], "pending")
        self.assertEqual(rows["block.review"]["decision"], "pending")
        self.assertEqual(rows["block.risk"]["decision"], "pending")
        self.assertEqual(rows["block.override"]["decision"], "pending")
        self.assertEqual(rows["block.human"]["reviewer"], "alice")
        self.assertIn("bulk:block", rows["block.keep"]["reviewer"])

    def test_accept_include_modify(self) -> None:
        self.assertEqual(self._accept(include_modify=True), 0)
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.modify"]["decision"], "accepted")
        self.assertIn("bulk:block", rows["block.modify"]["reviewer"])

    def test_accept_is_idempotent(self) -> None:
        self._accept()
        before = (self.run / "review.csv").read_bytes()
        self._accept()
        after = (self.run / "review.csv").read_bytes()
        self.assertEqual(before, after)

    def test_unaccept_only_reverts_bulk(self) -> None:
        self._accept()
        self.assertEqual(
            review.cmd_unaccept(
                SimpleNamespace(run=str(self.run), family="block", since=None)
            ),
            0,
        )
        rows = {row["key"]: row for row in self._rows()}
        self.assertEqual(rows["block.keep"]["decision"], "pending")
        self.assertEqual(rows["block.keep"]["reviewer"], "")
        self.assertEqual(rows["block.human"]["decision"], "accepted")
        self.assertEqual(rows["block.human"]["reviewer"], "alice")

    def test_summary_check_matches(self) -> None:
        rows = self._rows()
        summary = review.compute_summary(self.run, rows)
        review.write_summary(self.run, summary)
        self.assertEqual(
            review.cmd_summary(SimpleNamespace(run=str(self.run), check=True)),
            0,
        )
        # Corrupt the aggregate and ensure --check fails.
        summary["totals"]["pending"] += 1
        (self.run / "review_summary.json").write_text(
            json.dumps(summary), encoding="utf-8"
        )
        from common import CliError

        with self.assertRaises(CliError) as context:
            review.cmd_summary(SimpleNamespace(run=str(self.run), check=True))
        self.assertEqual(context.exception.code, "SUMMARY_MISMATCH")

    def test_summary_handles_a_queue_flags(self) -> None:
        rows = self._rows() + [
            _row("block.a_risk", status="MODIFY", queue="A", flags="real_person"),
            _row("block.a_format", status="MODIFY", queue="A", flags="format_code"),
        ]
        summary = review.compute_summary(self.run, rows)
        bucket = summary["families"]["block"]
        self.assertEqual(bucket["a_reasons"]["风险 flag"], 1)
        self.assertEqual(bucket["a_reasons"]["格式 flag"], 1)

    def test_set_to_official_becomes_keep(self) -> None:
        self.assertEqual(
            review.cmd_set(
                SimpleNamespace(
                    run=str(self.run),
                    key="block.review",
                    value="官方",
                    notes="use official",
                    sfc=None,
                    sfw=None,
                    clear_overrides=False,
                    reviewer="bob",
                )
            ),
            0,
        )
        row = {r["key"]: r for r in self._rows()}["block.review"]
        self.assertEqual(row["status"], "KEEP")
        self.assertEqual(row["decision"], "accepted")

    def test_set_can_add_overrides(self) -> None:
        self.assertEqual(
            review.cmd_set(
                SimpleNamespace(
                    run=str(self.run),
                    key="block.review",
                    value="梗",
                    notes="",
                    sfc="严格",
                    sfw="工作",
                    clear_overrides=False,
                    reviewer="bob",
                )
            ),
            0,
        )
        row = {r["key"]: r for r in self._rows()}["block.review"]
        self.assertEqual(row["decision"], "edited")
        self.assertEqual(row["sfc_value"], "严格")
        self.assertEqual(row["sfw_value"], "工作")

    def test_queue_for(self) -> None:
        candidate = {
            "key": "block.x",
            "status": "MODIFY",
            "confidence": 0.9,
            "evidence_keys": ["a", "b"],
            "flags": [],
        }
        self.assertEqual(review.queue_for(candidate, {}), "B")
        candidate["confidence"] = 0.5
        self.assertEqual(review.queue_for(candidate, {}), "A")
        candidate.update(confidence=0.9, flags=["real_person"])
        self.assertEqual(review.queue_for(candidate, {}), "A")


if __name__ == "__main__":
    unittest.main()
