"""Structured-output tests: Responses API schema first, json_object fallback."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest import mock

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import generate  # noqa: E402


class FakeResponse:
    def __init__(self, status: int = 200, body: dict | None = None, text: str = ""):
        self.status_code = status
        self._body = body or {}
        self.text = text

    def json(self):
        return self._body

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}", response=self)


def _chat_body(content: str) -> dict:
    return {
        "choices": [{"message": {"content": content}}],
        "usage": {"prompt_tokens": 100, "completion_tokens": 20},
    }


class StructuredOutputTests(unittest.TestCase):
    def setUp(self) -> None:
        self.settings = {
            "provider": "openai",
            "base_url": "https://api.deepseek.com",
            "api_key": "test",
            "model": "deepseek-flash",
            "temperature": 0.7,
        }
        self.payload = {"batch_id": "t/b-01", "entries": []}

    def test_deepseek_uses_responses_json_schema(self) -> None:
        body = {
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "content": [
                        {"type": "output_text", "text": '{"results": []}'}
                    ],
                }
            ],
            "usage": {"input_tokens": 100, "output_tokens": 20},
        }
        with mock.patch("requests.post", return_value=FakeResponse(200, body)) as post:
            data, usage, _cost = generate.call_openai(
                self.settings, "system", self.payload, max_tokens=1000
            )
        self.assertEqual(data, {"results": []})
        self.assertEqual(usage["prompt_tokens"], 100)
        url = post.call_args.args[0]
        sent = post.call_args.kwargs["json"]
        self.assertTrue(url.endswith("/responses"))
        self.assertEqual(sent["text"]["format"]["type"], "json_schema")
        self.assertEqual(sent["text"]["format"]["name"], "translation_batch")
        self.assertIn("schema", sent["text"]["format"])

    def test_deepseek_falls_back_to_chat_json_object(self) -> None:
        responses = [
            FakeResponse(400, text="response_format json_schema is not supported"),
            FakeResponse(200, _chat_body('{"results": []}')),
        ]
        with mock.patch("requests.post", side_effect=responses) as post:
            data, _usage, _cost = generate.call_openai(
                self.settings, "system", self.payload, max_tokens=1000
            )
        self.assertEqual(data, {"results": []})
        self.assertTrue(self.settings.get("schema_unsupported"))
        first = post.call_args_list[0]
        second = post.call_args_list[1]
        self.assertTrue(first.args[0].endswith("/responses"))
        self.assertTrue(second.args[0].endswith("/chat/completions"))
        self.assertEqual(second.kwargs["json"]["response_format"], {"type": "json_object"})

    def test_generic_gateway_tries_chat_schema_then_json_object(self) -> None:
        settings = dict(self.settings, base_url="https://api.example.com/v1")
        responses = [
            FakeResponse(400, text="json_schema unsupported"),
            FakeResponse(200, _chat_body('{"results": []}')),
        ]
        with mock.patch("requests.post", side_effect=responses) as post:
            data, _usage, _cost = generate.call_openai(
                settings, "system", self.payload, max_tokens=1000
            )
        self.assertEqual(data, {"results": []})
        first = post.call_args_list[0]
        second = post.call_args_list[1]
        self.assertEqual(first.kwargs["json"]["response_format"]["type"], "json_schema")
        self.assertEqual(second.kwargs["json"]["response_format"], {"type": "json_object"})

    def test_schema_disabled_flag_skips_responses(self) -> None:
        self.settings["schema_unsupported"] = True
        with mock.patch(
            "requests.post",
            return_value=FakeResponse(200, _chat_body('{"results": []}')),
        ) as post:
            generate.call_openai(self.settings, "system", self.payload, max_tokens=1000)
        self.assertTrue(post.call_args.args[0].endswith("/chat/completions"))
        self.assertEqual(
            post.call_args.kwargs["json"]["response_format"], {"type": "json_object"}
        )


if __name__ == "__main__":
    unittest.main()
