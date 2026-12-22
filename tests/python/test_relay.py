"""Offline tests for the custom Telegram relay helper CLI."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _fakes import install_fake_credentials

install_fake_credentials()

RELAY_PATH = ROOT / "connectors" / "custom.telegram-relay" / "bin" / "relay.py"
SPEC = importlib.util.spec_from_file_location("relay", RELAY_PATH)
relay = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(relay)


class FakeResponse:
    def __init__(self, data):
        self._data = data

    def read(self):
        return self._data

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class FakeOpener:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if not self.responses:
            raise AssertionError(f"unexpected request: {request.full_url}")
        return FakeResponse(self.responses.pop(0))


def invoke(argv, response=b'{"ok": true}'):
    opener = FakeOpener([response])
    stdout = io.StringIO()
    stderr = io.StringIO()
    with mock.patch.object(urllib.request, "build_opener", return_value=opener) as build_opener, \
            mock.patch.object(sys, "argv", ["relay.py", *argv]), \
            contextlib.redirect_stdout(stdout), \
            contextlib.redirect_stderr(stderr):
        relay.main()
    return opener, stdout.getvalue(), stderr.getvalue(), build_opener


def request_details(request):
    header_items = request.header_items()
    headers = {key.lower(): value for key, value in header_items}
    body = json.loads(request.data.decode()) if request.data else None
    return {
        "url": request.full_url,
        "method": request.get_method(),
        "headers": headers,
        "body": body,
    }


class RelayCliTests(unittest.TestCase):
    def assert_single_request(self, argv, expected_url, expected_method, expected_body,
                              response=b'{"ok": true}'):
        opener, stdout, stderr, build_opener = invoke(argv, response)
        self.assertEqual(len(opener.requests), 1)
        details = request_details(opener.requests[0])
        self.assertEqual(details["url"], "https://YOUR_WORKER_HOST" + expected_url)
        self.assertEqual(details["method"], expected_method)
        self.assertEqual(details["headers"]["user-agent"], "Muse-Telegram-Relay/1.0")
        self.assertEqual(details["headers"]["content-type"], "application/json")
        self.assertEqual(details["headers"]["authorization"], "Bearer hsurr:test")
        self.assertEqual(details["body"], expected_body)
        self.assertEqual(json.loads(stdout), json.loads(response))
        self.assertEqual(stderr, "")
        handlers = build_opener.call_args.args[0]
        self.assertIsInstance(handlers, relay.NoRedirect)
        return details

    def test_claim_with_limit(self):
        self.assert_single_request(
            ["claim", "--limit", "5"],
            "/claim",
            "POST",
            {"limit": 5},
        )

    def test_claim_without_limit_omits_limit(self):
        self.assert_single_request(
            ["claim"],
            "/claim",
            "POST",
            {},
        )

    def test_ack_with_token_and_keys(self):
        self.assert_single_request(
            ["ack", "--token", "tok", "u:1", "u:2"],
            "/ack",
            "POST",
            {"keys": ["u:1", "u:2"], "claim_token": "tok"},
        )

    def test_fail_with_token_error_and_keys(self):
        self.assert_single_request(
            ["fail", "--token", "tok", "--error", '{"code":"temporary","message":"x"}', "u:1"],
            "/fail",
            "POST",
            {
                "keys": ["u:1"],
                "claim_token": "tok",
                "error": {"code": "temporary", "message": "x"},
            },
        )

    def test_status(self):
        self.assert_single_request(
            ["status"],
            "/status",
            "GET",
            None,
        )

    def test_doctor(self):
        self.assert_single_request(
            ["doctor"],
            "/doctor",
            "GET",
            None,
        )

    def test_cache_with_ttl_and_html_text(self):
        self.assert_single_request(
            ["cache", "today", "--text", "<b>x</b>", "--ttl-seconds", "120"],
            "/cache",
            "POST",
            {"key": "today", "text": "<b>x</b>", "ttl_seconds": 120},
        )

    def test_cache_with_reply_markup(self):
        self.assert_single_request(
            ["cache", "today", "--text", "x", "--reply-markup", '{"inline_keyboard":[]}'],
            "/cache",
            "POST",
            {"key": "today", "text": "x", "reply_markup": {"inline_keyboard": []}},
        )

    def test_outbound_text(self):
        self.assert_single_request(
            ["outbound", "text", "--idempotency-key", "k", "--text", "hi",
             "--reply-to-message-id", "9"],
            "/outbound",
            "POST",
            {
                "type": "text",
                "idempotency_key": "k",
                "text": "hi",
                "reply_to_message_id": 9,
            },
        )

    def test_outbound_text_optional_fields(self):
        self.assert_single_request(
            ["outbound", "text", "--idempotency-key", "k", "--text", "hi",
             "--reply-markup", '{"remove_keyboard":true}', "--chat-id", "123",
             "--correlation-id", "corr-1"],
            "/outbound",
            "POST",
            {
                "type": "text",
                "idempotency_key": "k",
                "text": "hi",
                "reply_markup": {"remove_keyboard": True},
                "chat_id": "123",
                "correlation_id": "corr-1",
            },
        )

    def test_outbound_text_scheduled_and_markdown(self):
        self.assert_single_request(
            ["outbound", "text", "--idempotency-key", "k", "--text", "## Hi\n\n- **bold**",
             "--send-at", "2026-12-23T10:00:00Z", "--markdown"],
            "/outbound",
            "POST",
            {
                "type": "text",
                "idempotency_key": "k",
                "text": "<b>Hi</b>\n\n• <b>bold</b>",
                "send_at": "2026-12-23T10:00:00Z",
            },
        )

    def test_outbound_edit_markdown(self):
        self.assert_single_request(
            ["outbound", "edit", "--idempotency-key", "e", "--message-id", "55",
             "--text", "**done**", "--markdown"],
            "/outbound",
            "POST",
            {
                "type": "edit",
                "idempotency_key": "e",
                "message_id": 55,
                "text": "<b>done</b>",
            },
        )

    def test_markdown_command_chunks_without_http(self):
        opener, stdout, stderr, _ = invoke(
            ["markdown", "--text", "one\n\ntwo\n\nthree", "--chunk-size", "10"]
        )
        self.assertEqual(opener.requests, [])
        self.assertEqual(json.loads(stdout), {"chunks": ["one\n\ntwo", "three"]})
        self.assertEqual(stderr, "")

    def test_markdown_command_reads_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "message.md"
            path.write_text("# Title\n\nBody `<x>`", encoding="utf-8")
            opener, stdout, stderr, _ = invoke(["markdown", "--file", str(path)])
        self.assertEqual(opener.requests, [])
        self.assertEqual(json.loads(stdout), {"chunks": ["<b>Title</b>\n\nBody <code>&lt;x&gt;</code>"]})
        self.assertEqual(stderr, "")

    def test_markdown_outbound_too_long_exits_before_http(self):
        opener = FakeOpener([])
        stderr = io.StringIO()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", [
                    "relay.py", "outbound", "text", "--idempotency-key", "k",
                    "--text", "x" * 4097, "--markdown",
                ]), \
                contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(opener.requests, [])
        self.assertIn("4096", stderr.getvalue())

    def test_outbound_edit(self):
        self.assert_single_request(
            ["outbound", "edit", "--idempotency-key", "e", "--message-id", "55",
             "--text", "new"],
            "/outbound",
            "POST",
            {
                "type": "edit",
                "idempotency_key": "e",
                "message_id": 55,
                "text": "new",
            },
        )

    def test_outbound_status_url_encodes_query(self):
        self.assert_single_request(
            ["outbound-status", "a b"],
            "/outbound?idempotency_key=a%20b",
            "GET",
            None,
        )

    def test_trace_url_encodes_key(self):
        self.assert_single_request(
            ["trace", "u:7"],
            "/trace?key=u%3A7",
            "GET",
            None,
        )

    def test_renew_with_keys(self):
        self.assert_single_request(
            ["renew", "--token", "tok", "u:1", "u:2"],
            "/renew",
            "POST",
            {"claim_token": "tok", "keys": ["u:1", "u:2"]},
        )

    def test_renew_without_keys_omits_keys(self):
        self.assert_single_request(
            ["renew", "--token", "tok"],
            "/renew",
            "POST",
            {"claim_token": "tok"},
        )

    def test_action_set_with_detail(self):
        self.assert_single_request(
            ["action-set", "--update-id", "7", "--key", "send-email",
             "--status", "succeeded", "--detail", "msg-1"],
            "/action",
            "POST",
            {
                "update_id": 7,
                "action_key": "send-email",
                "status": "succeeded",
                "detail": "msg-1",
            },
        )

    def test_action_set_without_detail(self):
        self.assert_single_request(
            ["action-set", "--update-id", "7", "--key", "send-email", "--status", "started"],
            "/action",
            "POST",
            {"update_id": 7, "action_key": "send-email", "status": "started"},
        )

    def test_actions_filters(self):
        self.assert_single_request(
            ["actions", "--update-id", "7", "--key", "a b"],
            "/actions?update_id=7&action_key=a%20b",
            "GET",
            None,
        )
        self.assert_single_request(
            ["actions", "--update-id", "7"],
            "/actions?update_id=7",
            "GET",
            None,
        )

    def test_queue_still_works(self):
        self.assert_single_request(["queue"], "/queue", "GET", None)

    def test_wake_key_hashes_stripped_file_without_leaking_raw_key(self):
        raw_key = "raw-wake-key-do-not-print"
        with tempfile.TemporaryDirectory() as tmp:
            key_path = Path(tmp) / "wake.key"
            key_path.write_text(raw_key + "\n", encoding="utf-8")
            expected_hash = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()
            response = b'{"schema_version":1,"ok":true}'
            opener, stdout, stderr, build_opener = invoke(
                ["wake-key", "--hash-file", str(key_path)], response
            )
        self.assertEqual(len(opener.requests), 1)
        details = request_details(opener.requests[0])
        self.assertEqual(details["url"], "https://YOUR_WORKER_HOST/wake-key")
        self.assertEqual(details["method"], "POST")
        self.assertEqual(details["headers"]["user-agent"], "Muse-Telegram-Relay/1.0")
        self.assertEqual(details["headers"]["content-type"], "application/json")
        self.assertEqual(details["headers"]["authorization"], "Bearer hsurr:test")
        self.assertEqual(details["body"], {"hash": expected_hash})
        self.assertEqual(json.loads(stdout), json.loads(response))
        self.assertEqual(stderr, "")
        raw_body = opener.requests[0].data.decode("utf-8")
        self.assertNotIn(raw_key, raw_body)
        self.assertNotIn(raw_key, stdout)
        self.assertNotIn(raw_key, stderr)
        handlers = build_opener.call_args.args[0]
        self.assertIsInstance(handlers, relay.NoRedirect)

    def test_wake_key_clear_deletes_key(self):
        self.assert_single_request(
            ["wake-key-clear"],
            "/wake-key",
            "DELETE",
            None,
            response=b'{"schema_version":1,"ok":true}',
        )

    def test_setup_and_teardown_still_work(self):
        self.assert_single_request(["setup"], "/setup", "POST", {})
        self.assert_single_request(["teardown"], "/teardown", "POST", {})

    def test_sync_sessions_reads_file_and_posts(self):
        data = {
            "version": 1,
            "active_id": "s1",
            "next_number": 2,
            "sessions": [{"id": "s1", "number": 1, "title": "Main", "archived": False}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sessions.json"
            path.write_text(json.dumps(data), encoding="utf-8")
            self.assert_single_request(["sync-sessions", "--file", str(path)], "/sync/sessions", "POST", data)
            self.assert_single_request(
                ["sync-sessions", "--replace", "--file", str(path)],
                "/sync/sessions",
                "POST",
                {**data, "replace": True},
            )

    def test_sync_pending_reads_actions_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pending_actions.json"
            path.write_text(json.dumps({
                "actions": {"a1": {"description": "One"}},
                "awaiting": {"kind": "session_rename"},
                "notified_approval_ids": ["x"],
            }), encoding="utf-8")
            self.assert_single_request(
                ["sync-pending", "--file", str(path)],
                "/sync/pending",
                "POST",
                {"actions": {"a1": {"description": "One"}}},
            )

    def test_sessions_write_merges_and_preserves_extra_keys(self):
        response = {
            "ok": True,
            "synced": True,
            "active_id": "s2",
            "next_number": 3,
            "sessions": [{"id": "s2", "number": 2, "title": "Work", "archived": False}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sessions.json"
            path.write_text(json.dumps({
                "version": 1, "active_id": "s1", "next_number": 2,
                "sessions": [{"id": "s1", "number": 1, "title": "Main", "archived": False}],
                "note": "keep",
            }), encoding="utf-8")
            opener, stdout, stderr, _ = invoke(
                ["sessions", "--write", "--file", str(path)], json.dumps(response).encode()
            )
            self.assertEqual(len(opener.requests), 1)
            self.assertEqual(stderr, "")
            written = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(written["note"], "keep")
            self.assertEqual(written["active_id"], "s2")
            self.assertEqual(written["next_number"], 3)
            self.assertEqual(written["sessions"], response["sessions"])

    def test_sessions_write_unsynced_exits_without_writing(self):
        response = {"ok": True, "synced": False, "active_id": None, "next_number": None, "sessions": []}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sessions.json"
            original = json.dumps({"version": 1, "active_id": "s1", "next_number": 2, "sessions": []})
            path.write_text(original, encoding="utf-8")
            opener = FakeOpener([json.dumps(response).encode()])
            stdout = io.StringIO()
            stderr = io.StringIO()
            with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                    mock.patch.object(sys, "argv", ["relay.py", "sessions", "--write", "--file", str(path)]), \
                    contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as raised:
                    relay.main()
            self.assertNotEqual(raised.exception.code, 0)
            self.assertEqual(path.read_text(encoding="utf-8"), original)
            self.assertIn("not synced", stderr.getvalue())

    def test_pending_write_preserves_awaiting_and_notified(self):
        response = {
            "ok": True,
            "synced": True,
            "actions": {"a2": {"description": "Two", "status": "approved"}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pending_actions.json"
            path.write_text(json.dumps({
                "actions": {"a1": {"description": "Old"}},
                "awaiting": {"kind": "appchat_rename", "expires_at": "2999-01-01T00:00:00Z"},
                "notified_approval_ids": ["keep-me"],
            }), encoding="utf-8")
            opener, stdout, stderr, _ = invoke(
                ["pending", "--write", "--file", str(path)], json.dumps(response).encode()
            )
            self.assertEqual(len(opener.requests), 1)
            self.assertEqual(stderr, "")
            written = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(written["actions"], response["actions"])
            self.assertEqual(written["awaiting"]["kind"], "appchat_rename")
            self.assertEqual(written["notified_approval_ids"], ["keep-me"])

    def test_pending_write_unsynced_exits_without_writing(self):
        response = {"ok": True, "synced": False, "actions": {}}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pending_actions.json"
            original = json.dumps({"actions": {"a1": {}}, "awaiting": None, "notified_approval_ids": []})
            path.write_text(original, encoding="utf-8")
            opener = FakeOpener([json.dumps(response).encode()])
            with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                    mock.patch.object(sys, "argv", ["relay.py", "pending", "--write", "--file", str(path)]), \
                    contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    relay.main()
            self.assertNotEqual(raised.exception.code, 0)
            self.assertEqual(path.read_text(encoding="utf-8"), original)

    def test_sync_file_errors_exit_before_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.json"
            bad = Path(tmp) / "bad.json"
            bad.write_text("{bad", encoding="utf-8")
            wrong = Path(tmp) / "wrong.json"
            wrong.write_text(json.dumps({"actions": []}), encoding="utf-8")
            for argv in (
                ["relay.py", "sync-sessions", "--file", str(missing)],
                ["relay.py", "sync-sessions", "--file", str(bad)],
                ["relay.py", "sync-pending", "--file", str(missing)],
                ["relay.py", "sync-pending", "--file", str(wrong)],
            ):
                opener = FakeOpener([])
                stderr = io.StringIO()
                with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                        mock.patch.object(sys, "argv", argv), \
                        contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(stderr):
                    with self.assertRaises(SystemExit) as raised:
                        relay.main()
                self.assertNotEqual(raised.exception.code, 0)
                self.assertEqual(opener.requests, [])
                self.assertIn("error", stderr.getvalue())

    def test_telegram_bot_dir_env_used_for_default_paths(self):
        response = {
            "ok": True,
            "synced": True,
            "active_id": "s1",
            "next_number": 2,
            "sessions": [{"id": "s1", "number": 1, "title": "Main", "archived": False}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sessions.json"
            path.write_text(json.dumps({
                "version": 1, "active_id": "s9", "next_number": 9,
                "sessions": [{"id": "s9", "number": 9, "title": "Old", "archived": False}],
            }), encoding="utf-8")
            with mock.patch.dict(os.environ, {"TELEGRAM_BOT_DIR": tmp}):
                opener, stdout, stderr, _ = invoke(
                    ["sessions", "--write"], json.dumps(response).encode()
                )
            self.assertEqual(len(opener.requests), 1)
            self.assertEqual(stderr, "")
            written = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(written["active_id"], "s1")

    def test_malformed_error_exits_before_http(self):
        opener = FakeOpener([])
        stderr = io.StringIO()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", [
                    "relay.py", "fail", "--token", "tok", "--error", "{bad", "u:1",
                ]), \
                contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(opener.requests, [])
        self.assertIn("JSON", stderr.getvalue())

    def test_non_object_error_exits_before_http(self):
        opener = FakeOpener([])
        stderr = io.StringIO()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", [
                    "relay.py", "fail", "--token", "tok", "--error", "[]", "u:1",
                ]), \
                contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(opener.requests, [])

    def test_invalid_action_status_exits_before_http(self):
        opener = FakeOpener([])
        stderr = io.StringIO()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", [
                    "relay.py", "action-set", "--update-id", "7", "--key", "k",
                    "--status", "done",
                ]), \
                contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(opener.requests, [])

    def test_malformed_reply_markup_exits_before_http(self):
        opener = FakeOpener([])
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", [
                    "relay.py", "cache", "today", "--text", "x", "--reply-markup", "{bad",
                ]), \
                contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertNotEqual(raised.exception.code, 0)
        self.assertEqual(opener.requests, [])

    def test_http_error_prints_json_and_exits_one(self):
        error = urllib.error.HTTPError(
            "https://YOUR_WORKER_HOST/claim",
            400,
            "Bad Request",
            hdrs=None,
            fp=io.BytesIO(b'{"ok":false,"code":"invalid_limit"}'),
        )
        opener = mock.Mock()
        opener.open.side_effect = error
        stdout = io.StringIO()
        with mock.patch.object(urllib.request, "build_opener", return_value=opener), \
                mock.patch.object(sys, "argv", ["relay.py", "claim", "--limit", "0"]), \
                contextlib.redirect_stdout(stdout):
            with self.assertRaises(SystemExit) as raised:
                relay.main()
        self.assertEqual(raised.exception.code, 1)
        output = json.loads(stdout.getvalue())
        self.assertEqual(output["ok"], False)
        self.assertEqual(output["status"], 400)
        self.assertIn("invalid_limit", output["error"])


class MarkdownFormattingTests(unittest.TestCase):
    def test_blocks_headings_lists_quotes_code_and_tables(self):
        markdown = (
            "## Deploy\n\n"
            "- **bold** and [docs](https://example.com/a?b=1&c=2) and `x < y`\n\n"
            "> quoted *em*\n\n"
            "```js\nconst x = 1 < 2;\n```\n\n"
            "| Name | Value |\n"
            "| --- | --- |\n"
            "| a | 1 |"
        )
        expected = (
            "<b>Deploy</b>\n\n"
            "• <b>bold</b> and <a href=\"https://example.com/a?b=1&amp;c=2\">docs</a> and <code>x &lt; y</code>\n\n"
            "▎ quoted <i>em</i>\n\n"
            "<pre><code>const x = 1 &lt; 2;</code></pre>\n\n"
            "<pre>Name | Value\n-----+------\na    | 1    </pre>"
        )
        self.assertEqual(relay.markdown_to_telegram_html(markdown), expected)

    def test_inline_formatting_and_html_escaping(self):
        markdown = "Use **bold**, *italic*, _under_, ~~gone~~, and `a < b`.\n\nA < B & C"
        expected = "Use <b>bold</b>, <i>italic</i>, <i>under</i>, <s>gone</s>, and <code>a &lt; b</code>.\n\nA &lt; B &amp; C"
        self.assertEqual(relay.markdown_to_telegram_html(markdown), expected)

    def test_markdown_link_urls_are_not_rewritten_by_emphasis(self):
        markdown = "[a](https://example.com/_under_/__bold__/**star**/~~gone~~)"
        expected = '<a href="https://example.com/_under_/__bold__/**star**/~~gone~~">a</a>'
        self.assertEqual(relay.markdown_to_telegram_html(markdown), expected)
        markdown2 = "[**bold** and `code`](https://example.com/a_b_c)"
        expected2 = '<a href="https://example.com/a_b_c"><b>bold</b> and <code>code</code></a>'
        self.assertEqual(relay.markdown_to_telegram_html(markdown2), expected2)

    def test_chunking_keeps_each_chunk_within_limit(self):
        self.assertEqual(relay.chunk_telegram_html("short", 4096), ["short"])
        chunks = relay.chunk_telegram_html("one\n\ntwo\n\nthree", 10)
        self.assertEqual(chunks, ["one\n\ntwo", "three"])
        self.assertTrue(all(len(chunk) <= 10 for chunk in chunks))

    def test_chunking_rejects_oversized_single_line(self):
        with self.assertRaises(ValueError):
            relay.chunk_telegram_html("alpha beta gamma delta", 12)
        with self.assertRaises(ValueError):
            relay.chunk_telegram_html("<b>1234567890&amp;tail</b>", 20)

    def test_chunking_preserves_balanced_html_tags_across_lines(self):
        html = "<b>line one\nline two\nline three</b>"
        chunks = relay.chunk_telegram_html(html, 22)
        self.assertGreater(len(chunks), 1)
        for chunk in chunks:
            self.assertLessEqual(len(chunk), 22)
            self.assertEqual(chunk.count("<b>"), chunk.count("</b>"), chunk)
        import re
        visible = "\n".join(re.sub(r"<[^>]+>", "", chunk) for chunk in chunks)
        self.assertEqual(visible, "line one\nline two\nline three")

    def test_chunking_keeps_entities_atomic_at_line_boundaries(self):
        html = "<b>1234567890&amp;tail</b>\n<b>next</b>"
        chunks = relay.chunk_telegram_html(html, 26)
        self.assertEqual(chunks, ["<b>1234567890&amp;tail</b>", "<b>next</b>"])
        self.assertTrue(all(len(chunk) <= 26 for chunk in chunks))
        for chunk in chunks:
            self.assertNotIn("&", chunk.replace("&amp;", ""))


if __name__ == "__main__":
    unittest.main()
