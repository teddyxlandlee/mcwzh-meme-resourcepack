"""Term/relation graph tests: cross-family recall, term scope, family alias."""

from __future__ import annotations

import csv
import pathlib
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "scripts"))

import related  # noqa: E402
import rework  # noqa: E402
from common import REVIEW_COLUMNS  # noqa: E402


def _row(key: str, **overrides):
    row = {column: "" for column in REVIEW_COLUMNS}
    row.update(
        {
            "key": key,
            "family": key.split(".", 1)[0],
            "en_us": "",
            "zh_cn": "",
            "proposed": "",
            "status": "MODIFY",
            "queue": "B",
            "decision": "pending",
            "confidence": "0.90",
            "flags": "",
            "reviewer": "",
            "notes": "",
        }
    )
    row.update({name: str(value) for name, value in overrides.items()})
    return row


class RelatedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.run = pathlib.Path(self.tmp.name) / "run"
        self.run.mkdir()
        (self.run / "manifest.json").write_text(
            '{"schema": 1, "target": "test"}', encoding="utf-8"
        )
        self.main = {
            "item.minecraft.frostbite_spawn_egg": "冻尸刷怪蛋",
            "subtitles.entity.frostbite.ambient": "冻尸：低吼",
            "subtitles.entity.frostbite.death": "冻尸：死亡",
            "advancements.adventure.what_goes_around_comes_around.description": (
                "用冰球杀死冻尸"
            ),
            "block.minecraft.stone": "石头",
            "gui.frostbite_label": "冻尸",
        }
        self.rows = [
            _row(
                "entity.minecraft.frostbite",
                en_us="Frostbite",
                zh_cn="冻尸",
                proposed="冻尸",
            ),
            _row(
                "item.minecraft.frostbite_spawn_egg",
                en_us="Frostbite Spawn Egg",
                zh_cn="冻尸刷怪蛋",
                proposed="冻尸刷怪蛋",
            ),
            _row(
                "subtitles.entity.frostbite.ambient",
                en_us="Frostbite groans",
                zh_cn="冻尸：低吼",
                proposed="冻尸：低吼",
            ),
            _row(
                "subtitles.entity.frostbite.death",
                en_us="Frostbite dies",
                zh_cn="冻尸：死亡",
                proposed="冻尸：死亡",
            ),
            _row(
                "advancements.adventure.what_goes_around_comes_around.description",
                en_us="Kill a Frostbite using an Ice Ball",
                zh_cn="用冰球杀死冻尸",
                proposed="用冰球杀死冻尸",
            ),
            _row("block.minecraft.stone", en_us="Stone", zh_cn="石头"),
        ]
        with open(self.run / "review.csv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=REVIEW_COLUMNS, lineterminator="\n")
            writer.writeheader()
            writer.writerows(self.rows)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_related_is_cross_family(self) -> None:
        corpus = related.build_corpus(self.run, main=self.main)
        items = related.related_for(corpus, "entity.minecraft.frostbite", limit=20)
        keys = {item["key"] for item in items}
        self.assertIn("item.minecraft.frostbite_spawn_egg", keys)
        self.assertIn("subtitles.entity.frostbite.ambient", keys)
        self.assertIn(
            "advancements.adventure.what_goes_around_comes_around.description",
            keys,
        )
        self.assertNotIn("block.minecraft.stone", keys)
        reasons = {
            reason
            for item in items
            for reason in item["relations"]
        }
        self.assertTrue(any(reason.startswith("key_token:frostbite") for reason in reasons))
        self.assertTrue(any(reason.startswith("en_token:frostbite") for reason in reasons))

    def test_related_accepts_old_term(self) -> None:
        corpus = related.build_corpus(self.run, main=self.main)
        items = related.related_for(
            corpus, "entity.minecraft.frostbite", old_term="冻尸", limit=20
        )
        by_key = {item["key"]: item for item in items}
        self.assertIn("gui.frostbite_label", by_key)
        self.assertIn("value:old", by_key["gui.frostbite_label"]["relations"])
        self.assertNotIn("block.minecraft.stone", by_key)

    def test_term_scope_uses_relations_not_family(self) -> None:
        revision = {
            "old_term": "冻尸",
            "new_term": "霜咬",
            "scope": "term",
            "keys": ["entity.minecraft.frostbite"],
        }
        groups = rework._affected_keys(revision, self.main, self.run)
        exact = set(groups["exact_value"])
        self.assertIn("entity.minecraft.frostbite", exact)
        self.assertIn("item.minecraft.frostbite_spawn_egg", exact)
        self.assertIn(
            "advancements.adventure.what_goes_around_comes_around.description",
            exact,
        )
        self.assertNotIn("block.minecraft.stone", exact)

    def test_family_scope_uses_aliases(self) -> None:
        main = {
            "advancements.foo": "x",
            "advancement.bar": "y",
            "block.thing": "z",
        }
        with open(self.run / "review.csv", "w", encoding="utf-8", newline="") as fh:
            writer = csv.DictWriter(fh, fieldnames=REVIEW_COLUMNS, lineterminator="\n")
            writer.writeheader()
        revision = {
            "old_term": "",
            "new_term": "",
            "scope": "family",
            "keys": ["advancement.bar"],
        }
        groups = rework._affected_keys(revision, main, self.run)
        self.assertEqual(
            set(groups["key_slug"]), {"advancement.bar", "advancements.foo"}
        )

    def test_sheet_payload_has_related(self) -> None:
        import review

        (self.run / "progress.json").write_text(
            '{"schema": 1, "target": "test", "stages": {}}', encoding="utf-8"
        )
        out = self.run / "sheet.html"
        self.assertEqual(
            review.cmd_sheet(
                SimpleNamespace(run=str(self.run), out=str(out), open=False)
            ),
            0,
        )
        corpus = related.build_corpus(self.run, main=self.main)
        items = related.related_for(corpus, "entity.minecraft.frostbite")
        self.assertTrue(items)


if __name__ == "__main__":
    unittest.main()
