"""Apply tests with monkeypatched language paths (never touch the repo data)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import apply as apply_mod  # noqa: E402
import common  # noqa: E402
import finalize_review  # noqa: E402
from common import REVIEW_COLUMNS, render_review  # noqa: E402


class ApplyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.repo = base / "repo"
        self.run = base / "run"
        self.repo.mkdir()
        self.run.mkdir()
        self.main = self.repo / "zh_meme.json"
        self.sfc = self.repo / "sfc.json"
        self.sfw = self.repo / "sfw.json"
        self.filters = self.repo / "filters.json"

        self.old_main = {
            "block.minecraft.stone": "石头",
            "compat.old": "保留",
        }
        self.main.write_text(
            common.json_text(self.old_main, indent=4, sort_keys=True),
            encoding="utf-8",
        )
        self.sfc.write_text(
            common.json_text(
                {"block.minecraft.stone": "石头", "compat.legacy.add": "旧值"},
                indent=4,
                sort_keys=True,
            ),
            encoding="utf-8",
        )
        self.sfw.write_text(
            common.json_text({"compat.legacy.add": "旧工作值"}, indent=4, sort_keys=True),
            encoding="utf-8",
        )
        self.filters.write_text(
            json.dumps(
                {"sfc": {"石块": "鹅卵石"}, "sfw": {"半砖": "砖"}},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.zh = {
            "block.minecraft.stone": "石头",
            "block.minecraft.new_slab": "新台阶",
            "block.minecraft.new_wall": "新墙",
            "block.minecraft.rejected": "被拒",
        }
        self.en = {
            "block.minecraft.stone": "Stone",
            "block.minecraft.new_slab": "New Slab",
            "block.minecraft.new_wall": "New Wall",
            "block.minecraft.rejected": "Rejected",
        }
        self.decisions = {
            "schema": 1,
            "target": "test",
            "entries": {
                "block.minecraft.stone": {
                    "value": "石块",
                    "source": "MODIFY",
                    "decision": "accepted",
                    "sfc_value": None,
                    "sfw_value": None,
                },
                "block.minecraft.new_slab": {
                    "value": "新半砖",
                    "source": "MODIFY",
                    "decision": "accepted",
                    "sfc_value": None,
                    "sfw_value": "安全半砖",
                },
                "block.minecraft.new_wall": {
                    "value": "新墙",
                    "source": "KEEP",
                    "decision": "accepted",
                    "sfc_value": None,
                    "sfw_value": None,
                },
                "compat.old": {
                    "value": "保留改",
                    "source": "MODIFY",
                    "decision": "edited",
                    "sfc_value": None,
                    "sfw_value": None,
                },
            },
        }
        (self.run / "decisions.json").write_text(
            json.dumps(self.decisions, ensure_ascii=False), encoding="utf-8"
        )
        (self.run / "manifest.json").write_text(
            json.dumps({"schema": 1, "target": "test"}), encoding="utf-8"
        )
        (self.run / "diff.json").write_text(
            json.dumps(
                {
                    "schema": 1,
                    "target": "test",
                    "new": [
                        {"key": "block.minecraft.new_slab", "en_us": "New Slab", "zh_cn": "新台阶", "family": "block"},
                        {"key": "block.minecraft.new_wall", "en_us": "New Wall", "zh_cn": "新墙", "family": "block"},
                        {"key": "block.minecraft.rejected", "en_us": "Rejected", "zh_cn": "被拒", "family": "block"},
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        rows = [
            {
                "key": "block.minecraft.rejected",
                "family": "block",
                "en_us": "Rejected",
                "zh_cn": "被拒",
                "proposed": "",
                "status": "REVIEW",
                "queue": "A",
                "decision": "rejected",
                "final_zh_meme": "",
                "sfc_value": "",
                "sfw_value": "",
                "confidence": "0.3",
                "flags": "",
                "feedback": "",
                "term_revision_id": "",
                "reviewer": "bob",
                "notes": "",
            }
        ]
        (self.run / "review.csv").write_text(render_review(rows), encoding="utf-8")

        self.glossary = base / "glossary.json"
        self._env = mock.patch.dict(
            os.environ, {"LANG_UPDATE_GLOSSARY": str(self.glossary)}
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self._orig = {
            "common.MAIN_JSON": common.MAIN_JSON,
            "common.SFC_JSON": common.SFC_JSON,
            "common.SFW_JSON": common.SFW_JSON,
            "common.FILTERS_JSON": common.FILTERS_JSON,
            "apply.MAIN_JSON": apply_mod.MAIN_JSON,
            "apply.SFC_JSON": apply_mod.SFC_JSON,
            "apply.SFW_JSON": apply_mod.SFW_JSON,
            "apply.ensure_vanilla": apply_mod.ensure_vanilla,
            "finalize.ensure_vanilla": finalize_review.ensure_vanilla,
        }
        common.MAIN_JSON = self.main
        common.SFC_JSON = self.sfc
        common.SFW_JSON = self.sfw
        common.FILTERS_JSON = self.filters
        apply_mod.MAIN_JSON = self.main
        apply_mod.SFC_JSON = self.sfc
        apply_mod.SFW_JSON = self.sfw
        apply_mod.ensure_vanilla = lambda target, verbose=False: {
            "zh_cn": self.zh,
            "en_us": self.en,
        }

    def tearDown(self) -> None:
        common.MAIN_JSON = self._orig["common.MAIN_JSON"]
        common.SFC_JSON = self._orig["common.SFC_JSON"]
        common.SFW_JSON = self._orig["common.SFW_JSON"]
        common.FILTERS_JSON = self._orig["common.FILTERS_JSON"]
        apply_mod.MAIN_JSON = self._orig["apply.MAIN_JSON"]
        apply_mod.SFC_JSON = self._orig["apply.SFC_JSON"]
        apply_mod.SFW_JSON = self._orig["apply.SFW_JSON"]
        apply_mod.ensure_vanilla = self._orig["apply.ensure_vanilla"]
        finalize_review.ensure_vanilla = self._orig["finalize.ensure_vanilla"]
        self.tmp.cleanup()

    def test_dry_run_does_not_write(self) -> None:
        before = self.main.read_bytes()
        stats = apply_mod.apply(
            self.run, write=False, cleanup_legacy=False, force=False, write_report=False
        )
        self.assertTrue(stats["main_changed"])
        self.assertEqual(self.main.read_bytes(), before)

    def test_write_merge_overlays_and_idempotency(self) -> None:
        stats = apply_mod.apply(
            self.run, write=True, cleanup_legacy=False, force=False, write_report=False
        )
        self.assertTrue(stats["main_changed"])
        main = json.loads(self.main.read_text(encoding="utf-8"))
        self.assertEqual(main["block.minecraft.stone"], "石块")
        self.assertEqual(main["block.minecraft.new_slab"], "新半砖")
        self.assertEqual(main["block.minecraft.new_wall"], "新墙")
        self.assertEqual(main["compat.old"], "保留改")
        self.assertNotIn("block.minecraft.rejected", main)

        sfc = json.loads(self.sfc.read_text(encoding="utf-8"))
        sfw = json.loads(self.sfw.read_text(encoding="utf-8"))
        self.assertEqual(sfc["block.minecraft.stone"], "鹅卵石")
        self.assertEqual(sfc["compat.legacy.add"], "旧值")  # legacy preserved
        self.assertEqual(sfw["block.minecraft.new_slab"], "安全半砖")
        self.assertEqual(sfw["compat.legacy.add"], "旧工作值")

        second = apply_mod.apply(
            self.run, write=True, cleanup_legacy=False, force=False, write_report=False
        )
        self.assertFalse(second["main_changed"])
        self.assertFalse(second["sfc_changed"])
        self.assertFalse(second["sfw_changed"])

    def test_decision_validation_rejects_bad_keep(self) -> None:
        self.decisions["entries"]["block.minecraft.new_wall"]["value"] = "新墙改"
        (self.run / "decisions.json").write_text(
            json.dumps(self.decisions, ensure_ascii=False), encoding="utf-8"
        )
        from common import CliError

        with self.assertRaises(CliError) as context:
            apply_mod.apply(
                self.run, write=False, cleanup_legacy=False, force=False, write_report=False
            )
        self.assertEqual(context.exception.exit_code, 4)

    def test_finalize_blocks_on_pending(self) -> None:
        rows = [
            {
                "key": "block.minecraft.new_wall",
                "family": "block",
                "en_us": "New Wall",
                "zh_cn": "新墙",
                "proposed": "新墙",
                "status": "KEEP",
                "queue": "B",
                "decision": "pending",
                "final_zh_meme": "",
                "sfc_value": "",
                "sfw_value": "",
                "confidence": "0.9",
                "flags": "",
                "feedback": "",
                "term_revision_id": "",
                "reviewer": "",
                "notes": "",
            }
        ]
        (self.run / "review.csv").write_text(render_review(rows), encoding="utf-8")
        finalize_review.ensure_vanilla = lambda target, verbose=False: {
            "zh_cn": self.zh,
            "en_us": self.en,
        }
        from common import CliError

        with self.assertRaises(CliError) as context:
            finalize_review.finalize(self.run)
        self.assertEqual(context.exception.exit_code, 2)

    def test_finalize_builds_decisions(self) -> None:
        rows = [
            {
                "key": "block.minecraft.new_wall",
                "family": "block",
                "en_us": "New Wall",
                "zh_cn": "新墙",
                "proposed": "新墙",
                "status": "KEEP",
                "queue": "B",
                "decision": "accepted",
                "final_zh_meme": "",
                "sfc_value": "",
                "sfw_value": "",
                "confidence": "0.9",
                "flags": "",
                "feedback": "",
                "term_revision_id": "",
                "reviewer": "bulk:block",
                "notes": "batch",
            }
        ]
        (self.run / "review.csv").write_text(render_review(rows), encoding="utf-8")
        finalize_review.ensure_vanilla = lambda target, verbose=False: {
            "zh_cn": self.zh,
            "en_us": self.en,
        }
        # The fixture diff has 3 new keys; finalize does not check coverage,
        # apply does.  Just assert the decision entry/value for the KEEP row.
        decisions = finalize_review.finalize(self.run)
        self.assertEqual(decisions["entries"]["block.minecraft.new_wall"]["value"], "新墙")
        self.assertEqual(decisions["entries"]["block.minecraft.new_wall"]["source"], "KEEP")


    def test_glossary_violation_blocks_apply(self) -> None:
        self.glossary.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "entries": [
                        {
                            "id": "new-wall",
                            "en_us": "New Wall",
                            "zh_cn": "新墙",
                            "zh_meme": "新墙墙",
                            "status": "approved",
                            "severity": "error",
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        with self.assertRaises(Exception) as context:
            apply_mod.apply(
                self.run,
                write=False,
                cleanup_legacy=False,
                force=False,
                write_report=False,
            )
        self.assertIn("GLOSSARY_TERM", str(getattr(context.exception, "detail", "")) +
                      str(context.exception))


if __name__ == "__main__":
    unittest.main()
