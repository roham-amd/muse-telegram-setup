"""Offline tests for the custom Telegram bot connector helper."""

import argparse
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _fakes import install_fake_credentials

install_fake_credentials()

BOT_PATH = ROOT / "connectors" / "custom.telegram-bot" / "bin" / "telegram_bot.py"
SPEC = importlib.util.spec_from_file_location("telegram_bot", BOT_PATH)
telegram_bot = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(telegram_bot)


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


class UploadDownloadTests(unittest.TestCase):
    def test_safe_upload_filename(self):
        self.assertEqual(telegram_bot.safe_upload_filename('/tmp/we"ird\r\nname.bin'),
                         "we_ird__name.bin")

    def test_file_url_quotes_segments_but_not_surrogate(self):
        self.assertEqual(telegram_bot.file_url("photos/a b#1.jpg"),
                         "https://api.telegram.org/file/botsurr:test/photos/a%20b%231.jpg")
        with self.assertRaises(SystemExit):
            telegram_bot.file_url("photos/../secret")

    def test_upload_49mib_multipart_is_complete(self):
        size = 49 * 1024 * 1024
        pattern = bytes(range(256))
        content = (pattern * (size // len(pattern) + 1))[:size]
        fd, path = tempfile.mkstemp(prefix="upload-", suffix=".bin")
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(content)
            opener = FakeOpener([b'{"ok": true, "result": {"message_id": 7}}'])
            args = argparse.Namespace(
                method="sendDocument",
                field="document",
                file=path,
                params='{"chat_id": 123}',
                timeout=120,
            )
            stdout = io.StringIO()
            with mock.patch.object(telegram_bot.urllib.request, "build_opener",
                                   return_value=opener), contextlib.redirect_stdout(stdout):
                telegram_bot.cmd_upload(args)
            self.assertEqual(json.loads(stdout.getvalue())["result"]["message_id"], 7)
            self.assertEqual(len(opener.requests), 1)
            request = opener.requests[0]
            body = request.data
            content_type = request.get_header("Content-type")
            self.assertTrue(content_type.startswith("multipart/form-data; boundary="))
            boundary = content_type.split("boundary=", 1)[1]
            self.assertIn(content, body)
            self.assertIn(
                f'Content-Disposition: form-data; name="document"; filename="{os.path.basename(path)}"'.encode(),
                body,
            )
            self.assertTrue(body.endswith(f"--{boundary}--\r\n".encode()))
        finally:
            os.unlink(path)

    def test_download_writes_bytes(self):
        opener = FakeOpener([
            b'{"ok": true, "result": {"file_path": "docs/a b.bin"}}',
            b"hello",
        ])
        with tempfile.TemporaryDirectory() as tmp:
            destination = os.path.join(tmp, "nested", "out.bin")
            args = argparse.Namespace(file_id="abc", destination=destination, timeout=120)
            stdout = io.StringIO()
            with mock.patch.object(telegram_bot.urllib.request, "build_opener",
                                   return_value=opener), contextlib.redirect_stdout(stdout):
                telegram_bot.cmd_download(args)
            with open(destination, "rb") as handle:
                self.assertEqual(handle.read(), b"hello")
            self.assertEqual(len(opener.requests), 2)
            self.assertEqual(
                opener.requests[1].full_url,
                "https://api.telegram.org/file/botsurr:test/docs/a%20b.bin",
            )


if __name__ == "__main__":
    unittest.main()
