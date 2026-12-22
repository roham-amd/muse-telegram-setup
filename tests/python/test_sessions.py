"""Offline tests for the Telegram chat sessions helper."""

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

SESSIONS_PATH = ROOT / "templates" / "sessions.py"
SPEC = importlib.util.spec_from_file_location("sessions", SESSIONS_PATH)
sessions = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sessions)


class SessionsTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        env_patch = mock.patch.dict(os.environ, {"TELEGRAM_BOT_DIR": str(self.dir)})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def run_cli(self, *args):
        stdout = io.StringIO()
        stderr = io.StringIO()
        code = 0
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                sessions.main(list(args))
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
        return code, json.loads(stdout.getvalue())

    def invoke(self, *args):
        code, payload = self.run_cli(*args)
        self.assertEqual(code, 0, payload)
        self.assertTrue(payload["ok"])
        return payload

    def error_of(self, *args):
        code, payload = self.run_cli(*args)
        self.assertEqual(code, 1, payload)
        self.assertFalse(payload["ok"])
        return payload

    def history_path(self, session_id):
        return self.dir / "sessions" / f"{session_id}.jsonl"


class SessionsHelperTests(SessionsTestCase):
    def test_bootstrap_creates_main_session_and_empty_history(self):
        out = self.invoke("show")
        self.assertEqual(out["active_id"], "s1")
        self.assertEqual(out["next_number"], 2)
        session = out["sessions"][0]
        self.assertEqual(session["title"], "Main")
        self.assertEqual(session["number"], 1)
        self.assertEqual(Path(session["history_path"]), self.history_path("s1"))
        self.assertEqual(self.history_path("s1").read_text(encoding="utf-8"), "")

    def test_bootstrap_migrates_legacy_history(self):
        legacy_text = '{"role":"user","text":"hi"}\n{"role":"assistant","text":"hello"}\n'
        (self.dir / "history.jsonl").write_text(legacy_text, encoding="utf-8")
        out = self.invoke("show")
        self.assertEqual(self.history_path("s1").read_text(encoding="utf-8"), legacy_text)
        self.assertFalse((self.dir / "history.jsonl").exists())
        self.assertEqual(Path(out["sessions"][0]["history_path"]), self.history_path("s1"))

    def test_show_is_idempotent(self):
        first = self.invoke("show")
        second = self.invoke("show")
        self.assertEqual(first, second)
        self.assertEqual(len(second["sessions"]), 1)

    def test_create_default_and_custom_title(self):
        out = self.invoke("create")
        self.assertEqual(out["active_id"], "s2")
        self.assertEqual(out["session"]["title"], "Chat 2")
        self.assertTrue(self.history_path("s2").exists())
        out = self.invoke("create", "--title", "Work")
        self.assertEqual(out["active_id"], "s3")
        self.assertEqual(out["session"]["title"], "Work")
        self.assertTrue(self.history_path("s3").exists())

    def test_use_by_number_title_id_and_unknown(self):
        self.invoke("create", "--title", "Work")
        self.assertEqual(self.invoke("use", "1")["active_id"], "s1")
        self.assertEqual(self.invoke("use", "work")["active_id"], "s2")
        self.assertEqual(self.invoke("use", "s1")["active_id"], "s1")
        self.assertEqual(self.error_of("use", "99")["error"], "not_found")

    def test_resolution_ambiguity_and_archived_target(self):
        self.invoke("create", "--title", "Work")
        self.invoke("create", "--title", "work")
        self.assertEqual(self.error_of("use", "work")["error"], "ambiguous_title")
        self.invoke("archive", "s2")
        self.assertEqual(self.error_of("use", "s2")["error"], "archived")

    def test_rename_requires_title(self):
        self.invoke("create", "--title", "Old")
        self.assertEqual(self.invoke("rename", "2", "--title", "New")["session"]["title"], "New")
        self.assertEqual(self.error_of("rename", "2", "--title", "  ")["error"], "title_required")
        titles = [s["title"] for s in self.invoke("show")["sessions"] if s["id"] == "s2"]
        self.assertEqual(titles, ["New"])

    def test_archive_restore_non_active(self):
        self.invoke("create")
        self.invoke("use", "s1")
        self.assertTrue(self.invoke("archive", "s2")["session"]["archived"])
        self.assertEqual(self.invoke("show")["active_id"], "s1")
        self.assertFalse(self.invoke("restore", "s2")["session"]["archived"])

    def test_archive_active_switches_to_most_recently_updated_other(self):
        clock = ["2026-12-22T00:00:01Z"]
        with mock.patch.object(sessions, "now_iso", side_effect=lambda: clock[0]):
            self.invoke("show")
            clock[0] = "2026-12-22T00:00:02Z"
            self.invoke("create")
            clock[0] = "2026-12-22T00:00:03Z"
            self.invoke("create")
            clock[0] = "2026-12-22T00:00:04Z"
            self.invoke("use", "s1")
            out = self.invoke("archive", "s1")
        self.assertEqual(out["active_id"], "s3")
        self.assertTrue(out["session"]["archived"])

    def test_archive_last_non_archived_refused(self):
        self.assertEqual(self.error_of("archive", "s1")["error"], "last_session")
        self.assertFalse(self.invoke("show")["sessions"][0]["archived"])

    def test_delete_switches_active_and_enforces_guard(self):
        self.invoke("create")
        self.assertEqual(self.error_of("delete", "s2")["error"], "confirm_required")
        out = self.invoke("delete", "s2", "--confirm")
        self.assertEqual(out["active_id"], "s1")
        self.assertEqual(out["deleted"]["id"], "s2")
        self.assertFalse(self.history_path("s2").exists())
        self.assertEqual(self.invoke("show")["next_number"], 3)
        self.assertEqual(self.error_of("delete", "s1", "--confirm")["error"], "last_session")
        self.assertEqual(self.invoke("show")["active_id"], "s1")

    def test_history_path_target_and_touch(self):
        clock = ["2026-12-22T00:00:01Z"]
        with mock.patch.object(sessions, "now_iso", side_effect=lambda: clock[0]):
            self.invoke("show")
            clock[0] = "2026-12-22T00:00:02Z"
            self.invoke("create")
            self.history_path("s2").unlink()
            out = self.invoke("history-path", "--session", "2")
            self.assertEqual(Path(out["path"]), self.history_path("s2"))
            self.assertEqual(out["session_id"], "s2")
            self.assertTrue(self.history_path("s2").exists())
            self.assertEqual(Path(self.invoke("history-path")["path"]), self.history_path("s2"))
            clock[0] = "2026-12-22T00:00:09Z"
            self.invoke("touch", "--session", "1")
        sessions_out = {s["id"]: s for s in self.invoke("show")["sessions"]}
        self.assertEqual(sessions_out["s1"]["updated_at"], "2026-12-22T00:00:09Z")
        self.assertEqual(sessions_out["s2"]["updated_at"], "2026-12-22T00:00:02Z")

    def test_failed_command_leaves_state_untouched(self):
        self.invoke("show")
        before = (self.dir / "sessions.json").read_text(encoding="utf-8")
        self.assertEqual(self.error_of("use", "nope")["error"], "not_found")
        self.assertEqual((self.dir / "sessions.json").read_text(encoding="utf-8"), before)
        self.assertEqual(
            sorted(p.name for p in self.dir.iterdir()),
            ["sessions", "sessions.json"],
        )
        self.assertEqual(
            sorted(p.name for p in self.history_path("s1").parent.iterdir()),
            ["s1.jsonl"],
        )

    def test_delete_archived_target_succeeds(self):
        self.invoke("create")
        self.invoke("archive", "s2")
        out = self.invoke("delete", "s2", "--confirm")
        self.assertEqual(out["deleted"]["id"], "s2")
        self.assertEqual(out["active_id"], "s1")
        self.assertFalse(self.history_path("s2").exists())

    def test_delete_history_move_error_leaves_state_untouched(self):
        self.invoke("create")
        state_before = (self.dir / "sessions.json").read_text(encoding="utf-8")
        real_replace = os.replace

        def failing_replace(src, dst):
            if str(src).endswith("s2.jsonl"):
                raise PermissionError(13, "file is in use", str(src))
            return real_replace(src, dst)

        with mock.patch.object(sessions.os, "replace", side_effect=failing_replace):
            code, payload = self.run_cli("delete", "2", "--confirm")
        self.assertEqual(code, 1)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"], "io_error")
        self.assertEqual((self.dir / "sessions.json").read_text(encoding="utf-8"), state_before)
        self.assertTrue(self.history_path("s2").exists())
        self.assertEqual(self.invoke("show")["active_id"], "s2")

    def test_delete_save_failure_restores_history(self):
        self.invoke("create")
        state_before = (self.dir / "sessions.json").read_text(encoding="utf-8")
        with mock.patch.object(sessions, "save_state", side_effect=OSError(5, "disk full")):
            code, payload = self.run_cli("delete", "2", "--confirm")
        self.assertEqual(code, 1)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"], "io_error")
        self.assertEqual((self.dir / "sessions.json").read_text(encoding="utf-8"), state_before)
        self.assertTrue(self.history_path("s2").exists())

    def test_state_lock_blocks_other_helper_calls(self):
        self.invoke("show")
        started = threading.Event()
        finished = threading.Event()
        failures = []

        def other():
            started.set()
            try:
                self.invoke("create", "--title", "Second")
            except Exception as exc:  # pragma: no cover - surfaced via assertion
                failures.append(exc)
            finally:
                finished.set()

        with sessions.state_lock():
            thread = threading.Thread(target=other)
            thread.start()
            self.assertTrue(started.wait(timeout=5))
            time.sleep(0.2)
            self.assertFalse(finished.is_set())
        thread.join(timeout=10)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertTrue(finished.is_set())
        titles = [session["title"] for session in self.invoke("show")["sessions"]]
        self.assertEqual(sorted(titles), ["Main", "Second"])

    def test_concurrent_creates_keep_both_sessions(self):
        self.invoke("show")
        barrier = threading.Barrier(2)
        results = []
        failures = []
        result_lock = threading.Lock()
        env = dict(os.environ, TELEGRAM_BOT_DIR=str(self.dir))

        def worker(title):
            barrier.wait(timeout=5)
            try:
                proc = subprocess.run(
                    [sys.executable, str(SESSIONS_PATH), "create", "--title", title],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=30,
                )
                if proc.returncode != 0:
                    raise AssertionError(proc.stdout or proc.stderr)
                payload = json.loads(proc.stdout)
                with result_lock:
                    results.append(payload)
            except Exception as exc:
                with result_lock:
                    failures.append(exc)

        threads = [
            threading.Thread(target=worker, args=(title,))
            for title in ("Alpha", "Beta")
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=35)
        self.assertEqual(failures, [])
        self.assertEqual(len(results), 2)
        state = self.invoke("show")
        self.assertEqual(
            sorted(session["title"] for session in state["sessions"]),
            ["Alpha", "Beta", "Main"],
        )
        self.assertEqual(len({session["id"] for session in state["sessions"]}), 3)
        self.assertEqual(state["next_number"], 4)
        for session in state["sessions"]:
            self.assertTrue(Path(session["history_path"]).exists())


if __name__ == "__main__":
    unittest.main()
