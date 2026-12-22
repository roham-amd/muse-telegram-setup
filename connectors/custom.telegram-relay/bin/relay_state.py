"""Session state files and file locking helpers for the relay helper."""

import contextlib
import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path

def telegram_bot_dir():
    raw = os.environ.get("TELEGRAM_BOT_DIR")
    if raw:
        return Path(raw).expanduser()
    return Path.home() / "workspace" / "telegram-bot"


def read_json_file(path, label):
    try:
        raw = Path(path).read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        print(json.dumps({"ok": False, "error": f"cannot read {label}"}), file=sys.stderr)
        raise SystemExit(1)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        print(json.dumps({"ok": False, "error": f"{label} must be valid JSON"}), file=sys.stderr)
        raise SystemExit(1)
    if not isinstance(data, dict):
        print(json.dumps({"ok": False, "error": f"{label} must be a JSON object"}), file=sys.stderr)
        raise SystemExit(1)
    return data


def atomic_write_json(path, data):
    path = Path(path)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, indent=2, ensure_ascii=False)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, path)
        except BaseException:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
    except OSError:
        print(json.dumps({"ok": False, "error": f"cannot write {path.name}"}), file=sys.stderr)
        raise SystemExit(1)


def _sessions_lock_path(base):
    key = hashlib.sha256(str(Path(base).resolve()).encode("utf-8")).hexdigest()[:24]
    return Path(tempfile.gettempdir()) / f"muse-telegram-sessions-{key}.lock"


def _try_lock(handle):
    if os.name == "nt":
        import msvcrt
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
    import fcntl
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def _unlock(handle):
    if os.name == "nt":
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


@contextlib.contextmanager
def sessions_state_lock(base, timeout=30.0):
    path = _sessions_lock_path(base)
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+b")
    acquired = False
    try:
        if os.name == "nt":
            handle.seek(0, os.SEEK_END)
            if handle.tell() == 0:
                handle.write(b"\0")
                handle.flush()
        deadline = time.monotonic() + timeout
        while not _try_lock(handle):
            if time.monotonic() >= deadline:
                print(json.dumps({"ok": False, "error": "busy"}), file=sys.stderr)
                raise SystemExit(1)
            time.sleep(0.02)
        acquired = True
        yield
    finally:
        try:
            if acquired:
                _unlock(handle)
        finally:
            handle.close()
