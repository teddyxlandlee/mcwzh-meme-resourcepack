"""Unit tests for the deterministic pieces (no network, no repo writes)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import diff as diff_mod  # noqa: E402
import generate  # noqa: E402
import validate  # noqa: E402
from common import family_of, split_slug  # noqa: E402


class DiffTests(unittest.TestCase):
    def test_five_buckets_and_origins(self) -> None:
        main = {"a.old": "旧", "removed.key": "保留"}
        target_en = {"a.old": "Old Script", "a.new": "New Thing", "en.only": "Only"}
        target_zh = {"a.old": "官方旧", "a.new": "官方新"}
        base_en = {"a.old": "Old"}
        base_zh = {"a.old": "旧", "a.new": "旧新"}

        result = diff_mod.compute_diff(
            "test", main, target_en, target_zh, base_en, base_zh, base="base"
        )
        self.assertEqual([item["key"] for item in result["new"]], ["a.new"])
        self.assertEqual(result["new"][0]["origin"], "translation_ahead")
        self.assertEqual(result["new"][0]["en_in_base"], False)
        self.assertEqual(result["new"][0]["zh_in_base"], True)
        changed = {item["key"]: item for item in result["changed_zh"]}
        self.assertEqual(changed["a.old"]["old_zh_cn"], "旧")
        self.assertEqual(result["changed_en"][0]["old_en_us"], "Old")
        self.assertEqual([item["key"] for item in result["removed"]], ["removed.key"])
        self.assertEqual([item["key"] for item in result["en_only"]], ["en.only"])
        self.assertEqual(result["changed_zh_status"], "known")

    def test_no_pinned_base_marks_unknown(self) -> None:
        result = diff_mod.compute_diff(
            "test",
            {},
            {"a.new": "New"},
            {"a.new": "新"},
            {"a.old": "Old"},
            None,
        )
        self.assertEqual(result["new"][0]["origin"], "new_en_unknown_zh")
        self.assertEqual(result["changed_zh_status"], "unknown")
        self.assertEqual(result["changed_zh"], [])


class SlugTests(unittest.TestCase):
    def test_split(self) -> None:
        self.assertEqual(
            split_slug("block.minecraft.calcite_slab"),
            ("block.minecraft", "calcite", "_slab"),
        )
        self.assertEqual(split_slug("a.b.c"), ("a.b", "c", ""))
        self.assertEqual(family_of("block.minecraft.stone"), "block")
        self.assertEqual(family_of("subtitles.entity.zombie.ambient"), "subtitles")


class PlaceholderTests(unittest.TestCase):
    def test_missing_argument_is_error(self) -> None:
        findings: list[dict] = []
        validate.check_placeholders(
            "k", "你已被禁言", "聊天被禁用。再按一次“%s”", findings
        )
        self.assertTrue(any(f["severity"] == "ERROR" for f in findings))

    def test_explicit_reorder_is_warn_not_error(self) -> None:
        findings: list[dict] = []
        validate.check_placeholders(
            "commands.spreadplayers.success.entities",
            "已以%2$s, %3$s为中心分散了%1$s个玩家，平均%4$s",
            "已将%s个实体围绕%s, %s分散，平均距离为%s",
            findings,
        )
        self.assertEqual([f["severity"] for f in findings], ["WARN"])
        self.assertEqual(findings[0]["code"], "PLACEHOLDER_ORDER")

    def test_type_change_is_warn(self) -> None:
        findings: list[dict] = []
        validate.check_placeholders("k", "%1$d", "%1$s", findings)
        self.assertEqual(findings[0]["code"], "PLACEHOLDER_TYPE")
        self.assertEqual(findings[0]["severity"], "WARN")

    def test_percent_literal(self) -> None:
        findings: list[dict] = []
        validate.check_placeholders("k", "100%", "100%%", findings)
        self.assertTrue(any(f["code"] == "PLACEHOLDER_MISSING" for f in findings))

    def test_format_code_allowlist(self) -> None:
        findings: list[dict] = []
        validate.check_format_codes(
            "enchantment.level.2", "ln §oe§r²", "II", findings
        )
        self.assertEqual(findings[0]["severity"], "INFO")

    def test_short_ui_length(self) -> None:
        findings: list[dict] = []
        validate.check_length("gui.foo", "长" * 41, "短", findings)
        self.assertEqual(findings[0]["code"], "TOO_LONG")

    def test_term_template(self) -> None:
        findings: list[dict] = []
        validate.check_terms(
            "block.minecraft.calcite_slab", "方解石台阶", findings, {}
        )
        self.assertEqual(findings[0]["code"], "TERM_TEMPLATE")


class NormalizeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.entry = {
            "key": "block.minecraft.calcite_slab",
            "en_us": "Calcite Slab",
            "zh_cn": "方解石台阶",
        }
        self.known = {
            "block.minecraft.calcite",
            "block.minecraft.andesite_slab",
            "block.minecraft.calcite_slab",
        }

    def test_keep_fills_official_value(self) -> None:
        result = generate.normalize_result(
            {"status": "KEEP"},
            self.entry,
            self.known,
            model="m",
            batch_id="b",
            family="block",
        )
        self.assertEqual(result["status"], "KEEP")
        self.assertEqual(result["zh_meme"], "方解石台阶")

    def test_modify_with_one_evidence_downgrades(self) -> None:
        result = generate.normalize_result(
            {
                "status": "MODIFY",
                "zh_meme": "凯尔希半砖",
                "evidence_keys": ["block.minecraft.calcite"],
                "confidence": 0.9,
            },
            self.entry,
            self.known,
            model="m",
            batch_id="b",
            family="block",
        )
        self.assertEqual(result["status"], "REVIEW")
        self.assertEqual(result["zh_meme"], "")

    def test_unknown_evidence_is_dropped(self) -> None:
        result = generate.normalize_result(
            {
                "status": "MODIFY",
                "zh_meme": "凯尔希半砖",
                "evidence_keys": [
                    "block.minecraft.calcite",
                    "block.minecraft.andesite_slab",
                    "nope.key",
                ],
                "confidence": 0.9,
            },
            self.entry,
            self.known,
            model="m",
            batch_id="b",
            family="block",
        )
        self.assertEqual(result["status"], "MODIFY")
        self.assertNotIn("nope.key", result["evidence_keys"])
        self.assertIn("evidence_unknown", result["flags"])

    def test_modify_equal_to_official_becomes_keep(self) -> None:
        result = generate.normalize_result(
            {"status": "MODIFY", "zh_meme": "方解石台阶"},
            self.entry,
            self.known,
            model="m",
            batch_id="b",
            family="block",
        )
        self.assertEqual(result["status"], "KEEP")


if __name__ == "__main__":
    unittest.main()
