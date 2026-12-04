"""Feedback parsing tests (rule-based; no model)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from parse_feedback import parse_comment  # noqa: E402


class FeedbackTests(unittest.TestCase):
    def test_edit_with_sfw_and_rationale(self) -> None:
        parsed = parse_comment(
            "改成“用冰球砸死冻尸”，理由：保持冻尸术语；sfw 用“用冰球击倒冻尸”"
        )
        self.assertIn("edit", parsed["actions"])
        self.assertIn("sfw", parsed["actions"])
        self.assertEqual(parsed["final_zh_meme"], "用冰球砸死冻尸")
        self.assertEqual(parsed["sfw_value"], "用冰球击倒冻尸")
        self.assertEqual(parsed["rationale"], "保持冻尸术语")
        self.assertEqual(parsed["scope"], "entry")
        self.assertEqual(parsed["needs_clarification"], [])

    def test_term_change_with_global_scope(self) -> None:
        parsed = parse_comment("把“红石”改成“赤石”，全局，理由是统一术语")
        self.assertEqual(parsed["term"], {"old": "红石", "new": "赤石"})
        self.assertEqual(parsed["scope"], "global")
        self.assertIn("term_change", parsed["actions"])
        self.assertIn("scope", parsed["actions"])

    def test_risk_flags(self) -> None:
        parsed = parse_comment("这条涉及真实人物，有争议，保留官方")
        self.assertIn("real_person", parsed["risk_flags"])
        self.assertIn("controversial", parsed["risk_flags"])
        self.assertIn("accept", parsed["actions"])

    def test_ambiguous_comment_asks_for_clarification(self) -> None:
        parsed = parse_comment("感觉不太好")
        self.assertTrue(parsed["needs_clarification"])
        self.assertLess(parsed["confidence"], 0.5)

    def test_term_without_scope_is_not_invented(self) -> None:
        parsed = parse_comment("把“红石”改成“赤石”")
        self.assertIsNone(parsed["scope"])
        self.assertTrue(parsed["needs_clarification"])


if __name__ == "__main__":
    unittest.main()
