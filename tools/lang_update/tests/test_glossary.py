"""Glossary: matching, cherry-picking, overlay fallback and enforcement."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import generate  # noqa: E402
import glossary  # noqa: E402
import validate  # noqa: E402


def _packed_ice() -> dict:
    return {
        "id": "packed-ice",
        "en_us": "Packed Ice",
        "zh_cn": "浮冰",
        "zh_meme": "商 品 冰",
        "notes": "全项目统一",
        "severity": "error",
        "status": "approved",
    }


class GlossaryDataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "glossary.json"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_missing_file_is_empty(self) -> None:
        data = glossary.load_glossary(self.path)
        self.assertEqual(data["entries"], [])

    def test_roundtrip_and_dedupe(self) -> None:
        data = glossary.load_glossary(self.path)
        result = glossary.add_entries(
            data, [_packed_ice()], status="approved", source="cli"
        )
        self.assertEqual(result["added"], ["packed-ice"])
        glossary.save_glossary(data, self.path)

        reloaded = glossary.load_glossary(self.path)
        self.assertEqual(len(reloaded["entries"]), 1)
        entry = reloaded["entries"][0]
        self.assertEqual(entry["zh_meme"], "商 品 冰")
        self.assertEqual(entry["severity"], "error")

        # Same term again is a no-op, not a duplicate id.
        again = glossary.add_entries(reloaded, [_packed_ice()], status="approved")
        self.assertEqual(again["added"], [])
        self.assertEqual(len(reloaded["entries"]), 1)

    def test_same_term_without_update_is_skipped(self) -> None:
        data = glossary.empty_glossary()
        glossary.add_entries(data, [_packed_ice()], status="approved")
        changed = dict(_packed_ice(), zh_meme="商品冰")
        result = glossary.add_entries(data, [changed], status="approved")
        self.assertEqual(result["added"], [])
        self.assertTrue(result["skipped"])
        self.assertEqual(data["entries"][0]["zh_meme"], "商 品 冰")
        result = glossary.add_entries(data, [changed], status="approved", update=True)
        self.assertEqual(result["updated"], ["packed-ice"])
        self.assertEqual(data["entries"][0]["zh_meme"], "商品冰")

    def test_approve_requires_existing_id(self) -> None:
        data = glossary.empty_glossary()
        glossary.add_entries(data, [_packed_ice()], status="draft")
        with self.assertRaises(Exception):
            glossary.set_entry(data, "nope", {"status": "approved"})
        entry = glossary.set_entry(data, "packed-ice", {"status": "approved"})
        self.assertEqual(entry["status"], "approved")
        self.assertEqual([e["id"] for e in glossary.approved_entries(data)], ["packed-ice"])

    def test_env_override(self) -> None:
        with mock.patch.dict(os.environ, {"LANG_UPDATE_GLOSSARY": str(self.path)}):
            self.assertEqual(glossary.glossary_path(), self.path)
        self.assertEqual(glossary.glossary_path(), glossary.GLOSSARY_JSON)


class MatchingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.entry = glossary.normalize_entry(_packed_ice(), status="approved")

    def test_word_boundary(self) -> None:
        self.assertTrue(glossary.term_in_text(self.entry, "Packed Ice Bricks"))
        self.assertTrue(glossary.term_in_text(self.entry, "packed ice"))
        self.assertFalse(glossary.term_in_text(self.entry, "Unpacked Iceberg"))
        self.assertFalse(glossary.term_in_text(self.entry, "Nice ice"))

    def test_key_form(self) -> None:
        self.assertTrue(
            glossary.term_in_key(self.entry, "block.minecraft.packed_ice_bricks")
        )
        self.assertFalse(glossary.term_in_key(self.entry, "block.minecraft.ice"))

    def test_substring_mode(self) -> None:
        entry = glossary.normalize_entry(
            dict(_packed_ice(), match="substring"), status="approved"
        )
        self.assertTrue(glossary.term_in_text(entry, "Unpacked Iceberg"))

    def test_cjk_substring(self) -> None:
        entry = glossary.normalize_entry(
            {
                "en_us": "friend",
                "zh_cn": "好友",
                "zh_meme": "好基友",
                "status": "approved",
            }
        )
        self.assertTrue(glossary.term_in_text(entry, "Your friend list"))
        self.assertTrue(glossary.term_in_text(entry, "a friend"))


class CherryPickTests(unittest.TestCase):
    def test_only_relevant_entries(self) -> None:
        entries = [
            glossary.normalize_entry(_packed_ice(), status="approved"),
            glossary.normalize_entry(
                {
                    "en_us": "Blue Ice",
                    "zh_cn": "蓝冰",
                    "zh_meme": "滑 滑 冰",
                    "status": "approved",
                }
            ),
        ]
        selected = glossary.select_entries(
            entries,
            en_texts=["Packed Ice Bricks"],
            keys=["block.minecraft.packed_ice_bricks"],
        )
        self.assertEqual([entry["id"] for entry in selected], ["packed-ice"])

    def test_official_chinese_hit_is_relevant(self) -> None:
        entry = glossary.normalize_entry(_packed_ice(), status="approved")
        selected = glossary.select_entries([entry], zh_texts=["浮冰砖"])
        self.assertEqual([item["id"] for item in selected], ["packed-ice"])

    def test_limit(self) -> None:
        entries = [
            glossary.normalize_entry(
                {"en_us": f"Term {index}", "zh_meme": f"词{index}", "status": "approved"}
            )
            for index in range(5)
        ]
        selected = glossary.select_entries(
            entries, en_texts=["Term 1 Term 2 Term 3 Term 4 Term 5"], limit=2
        )
        self.assertEqual(len(selected), 2)


class ViolationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.entry = glossary.normalize_entry(_packed_ice(), status="approved")

    def test_missing_rendering(self) -> None:
        hit = glossary.violation(self.entry, "浮冰砖")
        self.assertIsNotNone(hit)
        self.assertEqual(hit["severity"], "ERROR")
        self.assertEqual(hit["zh_meme"], "商 品 冰")
        self.assertIsNone(glossary.violation(self.entry, "商 品 冰砖"))

    def test_suggest_fix(self) -> None:
        self.assertEqual(
            glossary.suggest_fix(self.entry, "浮冰砖半砖"), "商 品 冰砖半砖"
        )
        self.assertIsNone(glossary.suggest_fix(self.entry, "冰砖"))

    def test_check_values_uses_key_and_en_us(self) -> None:
        findings = glossary.check_values(
            [self.entry],
            [
                {"key": "block.minecraft.packed_ice_bricks", "value": "浮冰砖"},
                {"key": "block.minecraft.ice", "value": "冰"},
            ],
            {"block.minecraft.packed_ice_bricks": "Packed Ice Bricks"},
        )
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0]["key"], "block.minecraft.packed_ice_bricks")

    def test_validate_reports_glossary_term(self) -> None:
        findings: list[dict] = []
        validate.check_glossary(
            [{"key": "block.minecraft.packed_ice_bricks", "value": "浮冰砖"}],
            {"block.minecraft.packed_ice_bricks": "Packed Ice Bricks"},
            [self.entry],
            findings,
        )
        self.assertEqual(findings[0]["code"], "GLOSSARY_TERM")
        self.assertEqual(findings[0]["severity"], "ERROR")

    def test_validate_respects_severity(self) -> None:
        warn_entry = glossary.normalize_entry(
            dict(_packed_ice(), severity="warn"), status="approved"
        )
        findings: list[dict] = []
        validate.check_glossary(
            [{"key": "block.minecraft.packed_ice_bricks", "value": "浮冰砖"}],
            {"block.minecraft.packed_ice_bricks": "Packed Ice Bricks"},
            [warn_entry],
            findings,
        )
        self.assertEqual(findings[0]["severity"], "WARN")


class OverlayTests(unittest.TestCase):
    def test_fallback_chain(self) -> None:
        sfc_only = glossary.normalize_entry(
            dict(_packed_ice(), sfc="商品冰"), status="approved"
        )
        self.assertEqual(
            glossary.overlay_mapping([sfc_only], "sfc"), {"商 品 冰": "商品冰"}
        )
        self.assertEqual(glossary.overlay_mapping([sfc_only], "sfw"), {})

        sfw_only = glossary.normalize_entry(
            dict(_packed_ice(), sfw="商品冰"), status="approved"
        )
        self.assertEqual(
            glossary.overlay_mapping([sfw_only], "sfw"), {"商 品 冰": "商品冰"}
        )
        # sfc is stricter: falls back to the sfw variant.
        self.assertEqual(
            glossary.overlay_mapping([sfw_only], "sfc"), {"商 品 冰": "商品冰"}
        )

    def test_no_variant_keeps_meme(self) -> None:
        entry = glossary.normalize_entry(_packed_ice(), status="approved")
        self.assertEqual(glossary.overlay_mapping([entry], "sfc"), {})
        self.assertEqual(glossary.overlay_mapping([entry], "sfw"), {})


class GeneratePromptTests(unittest.TestCase):
    def test_payload_and_prompt_carry_glossary(self) -> None:
        entry = glossary.normalize_entry(_packed_ice(), status="approved")
        payload = generate.build_user_payload(
            "t/block-01",
            "t",
            "block",
            [
                {
                    "key": "block.minecraft.packed_ice_bricks",
                    "en_us": "Packed Ice Bricks",
                    "zh_cn": "浮冰砖",
                }
            ],
            {},
            [entry],
        )
        self.assertEqual(payload["glossary"][0]["zh_meme"], "商 品 冰")
        self.assertIn("术语表", generate.SYSTEM_PROMPT)
        self.assertIn("glossary", payload)


class BatchInputTests(unittest.TestCase):
    def test_cache_key_changes_with_glossary(self) -> None:
        from common import batch_key

        self.assertNotEqual(
            batch_key("v", "block", ["k"], extra="a"),
            batch_key("v", "block", ["k"], extra="b"),
        )

    def test_batch_glossary_uses_neighbors(self) -> None:
        entry = glossary.normalize_entry(_packed_ice(), status="approved")
        picked = generate._batch_glossary(
            [{"key": "block.minecraft.ice", "en_us": "Ice", "zh_cn": "冰"}],
            {
                "block.minecraft.ice": {
                    "neighbors": [
                        {"key": "block.minecraft.packed_ice", "en_us": "Packed Ice"}
                    ]
                }
            },
            [entry],
        )
        self.assertEqual([item["id"] for item in picked], ["packed-ice"])


class ImportFileTests(unittest.TestCase):
    def test_read_import_file_accepts_sheet_payload(self) -> None:
        with tempfile.TemporaryDirectory() as name:
            path = Path(name) / "decisions.json"
            path.write_text(
                json.dumps(
                    {
                        "schema": 1,
                        "version": "t",
                        "glossary": [
                            {
                                "en_us": "Blue Ice",
                                "zh_cn": "蓝冰",
                                "zh_meme": "滑 滑 冰",
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            entries = glossary._read_import_file(str(path))
            self.assertEqual(entries[0]["en_us"], "Blue Ice")


if __name__ == "__main__":
    unittest.main()
