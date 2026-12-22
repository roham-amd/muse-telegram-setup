#!/usr/bin/env python3
"""Manage Telegram-side chat sessions for the Muse Telegram bot."""

import argparse
import contextlib
import hashlib
import json
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

STATE_NAME = "sessions.json"
SESSIONS_DIR = "sessions"
LOCK_TIMEOUT_SECONDS = 30.0
LOCK_POLL_SECONDS = 0.02


class CliError(Exception):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code
        self.detail = detail


def base_dir():
    raw = os.environ.get("TELEGRAM_BOT_DIR")
    if raw:
        return Path(raw).expanduser()
    return Path.home() / "workspace" / "telegram-bot"


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def state_path():
    return base_dir() / STATE_NAME


def history_path(session_id):
    return base_dir() / SESSIONS_DIR / f"{session_id}.jsonl"


def lock_path():
    key = hashlib.sha256(str(base_dir().resolve()).encode("utf-8")).hexdigest()[:24]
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
def state_lock(timeout=LOCK_TIMEOUT_SECONDS):
    path = lock_path()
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
                raise CliError("busy", "another sessions command is holding the lock")
            time.sleep(LOCK_POLL_SECONDS)
        acquired = True
        yield
    finally:
        try:
            if acquired:
                _unlock(handle)
        finally:
            handle.close()


def save_state(state):
    base = base_dir()
    (base / SESSIONS_DIR).mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(base), prefix=".sessions-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, state_path())
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_state():
    return json.loads(state_path().read_text(encoding="utf-8"))


def ensure_bootstrapped():
    base = base_dir()
    (base / SESSIONS_DIR).mkdir(parents=True, exist_ok=True)
    if state_path().exists():
        return load_state()
    stamp = now_iso()
    session = {
        "id": "s1",
        "number": 1,
        "title": "Main",
        "created_at": stamp,
        "updated_at": stamp,
        "archived": False,
    }
    state = {
        "version": 1,
        "active_id": "s1",
        "next_number": 2,
        "sessions": [session],
    }
    legacy = base / "history.jsonl"
    target = history_path("s1")
    if legacy.exists():
        os.replace(legacy, target)
    else:
        target.touch()
    save_state(state)
    return state


def public_session(session):
    return {
        "id": session["id"],
        "number": session["number"],
        "title": session["title"],
        "created_at": session["created_at"],
        "updated_at": session["updated_at"],
        "archived": session["archived"],
        "history_path": str(history_path(session["id"])),
    }


def active_session(state):
    for session in state["sessions"]:
        if session["id"] == state["active_id"]:
            return session
    raise CliError("not_found", "active session is missing from the registry")


def resolve_session(state, target):
    if target is None:
        raise CliError("not_found", "a session target is required")
    text = str(target).strip()
    if not text:
        raise CliError("not_found", "a session target is required")
    for session in state["sessions"]:
        if session["id"] == text:
            return session
    if text.isdigit():
        for session in state["sessions"]:
            if session["number"] == int(text):
                return session
        raise CliError("not_found", f"no session number {text}")
    matches = [
        session
        for session in state["sessions"]
        if session["title"].casefold() == text.casefold()
    ]
    if not matches:
        raise CliError("not_found", f"no session matching {text}")
    if len(matches) > 1:
        raise CliError("ambiguous_title", f"multiple sessions are named {text}")
    return matches[0]


def next_active_candidate(state, exclude_id):
    candidates = [
        session
        for session in state["sessions"]
        if session["id"] != exclude_id and not session["archived"]
    ]
    if not candidates:
        return None
    return max(candidates, key=lambda session: (session["updated_at"], session["number"]))


def clean_title(title):
    if title is None:
        return None
    cleaned = title.strip()
    if not cleaned:
        raise CliError("title_required", "a non-empty title is required")
    return cleaned


def command_show():
    state = ensure_bootstrapped()
    return {
        "ok": True,
        "active_id": state["active_id"],
        "next_number": state["next_number"],
        "sessions": [public_session(session) for session in state["sessions"]],
    }


def command_create(title):
    state = ensure_bootstrapped()
    number = state["next_number"]
    cleaned = clean_title(title)
    session = {
        "id": f"s{number}",
        "number": number,
        "title": cleaned if cleaned is not None else f"Chat {number}",
        "created_at": "",
        "updated_at": "",
        "archived": False,
    }
    history_path(session["id"]).touch()
    stamp = now_iso()
    session["created_at"] = stamp
    session["updated_at"] = stamp
    state["sessions"].append(session)
    state["next_number"] = number + 1
    state["active_id"] = session["id"]
    save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def command_use(target):
    state = ensure_bootstrapped()
    session = resolve_session(state, target)
    if session["archived"]:
        raise CliError("archived", f"session {session['number']} is archived; restore it first")
    session["updated_at"] = now_iso()
    state["active_id"] = session["id"]
    save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def command_rename(target, title):
    state = ensure_bootstrapped()
    session = resolve_session(state, target)
    cleaned = clean_title(title)
    if cleaned is None:
        raise CliError("title_required", "a non-empty title is required")
    session["title"] = cleaned
    session["updated_at"] = now_iso()
    save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def command_archive(target):
    state = ensure_bootstrapped()
    session = resolve_session(state, target)
    if not session["archived"]:
        if session["id"] == state["active_id"]:
            candidate = next_active_candidate(state, session["id"])
            if candidate is None:
                raise CliError("last_session", "the last active Telegram chat cannot be archived")
            state["active_id"] = candidate["id"]
        session["archived"] = True
        session["updated_at"] = now_iso()
        save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def command_restore(target):
    state = ensure_bootstrapped()
    session = resolve_session(state, target)
    if session["archived"]:
        session["archived"] = False
        session["updated_at"] = now_iso()
        save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def command_delete(target, confirm):
    state = ensure_bootstrapped()
    session = resolve_session(state, target)
    if not confirm:
        raise CliError("confirm_required", "deleting a Telegram chat requires --confirm")
    if not session["archived"] and session["id"] == state["active_id"]:
        candidate = next_active_candidate(state, session["id"])
        if candidate is None:
            raise CliError("last_session", "the last active Telegram chat cannot be deleted")
        state["active_id"] = candidate["id"]
    state["sessions"] = [
        item for item in state["sessions"] if item["id"] != session["id"]
    ]
    history = history_path(session["id"])
    trash = history.with_name(f".{session['id']}.deleted.tmp")
    moved = False
    if history.exists():
        os.replace(history, trash)
        moved = True
    try:
        save_state(state)
    except BaseException:
        if moved:
            try:
                os.replace(trash, history)
            except OSError:
                pass
        raise
    if moved:
        try:
            trash.unlink()
        except OSError:
            pass
    return {
        "ok": True,
        "active_id": state["active_id"],
        "deleted": public_session(session),
    }


def command_history_path(target):
    state = ensure_bootstrapped()
    session = active_session(state) if target is None else resolve_session(state, target)
    path = history_path(session["id"])
    if not path.exists():
        path.touch()
    return {
        "ok": True,
        "session_id": session["id"],
        "path": str(path),
    }


def command_touch(target):
    state = ensure_bootstrapped()
    session = active_session(state) if target is None else resolve_session(state, target)
    session["updated_at"] = now_iso()
    save_state(state)
    return {
        "ok": True,
        "active_id": state["active_id"],
        "session": public_session(session),
    }


def build_parser():
    parser = argparse.ArgumentParser(prog="sessions.py")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("show")
    create = sub.add_parser("create")
    create.add_argument("--title", default=None)
    use = sub.add_parser("use")
    use.add_argument("target")
    rename = sub.add_parser("rename")
    rename.add_argument("target")
    rename.add_argument("--title", required=True)
    archive = sub.add_parser("archive")
    archive.add_argument("target")
    restore = sub.add_parser("restore")
    restore.add_argument("target")
    delete = sub.add_parser("delete")
    delete.add_argument("target")
    delete.add_argument("--confirm", action="store_true")
    history = sub.add_parser("history-path")
    history.add_argument("--session", dest="session", default=None)
    touch = sub.add_parser("touch")
    touch.add_argument("--session", dest="session", default=None)
    return parser


def dispatch(args):
    if args.command == "show":
        return command_show()
    if args.command == "create":
        return command_create(args.title)
    if args.command == "use":
        return command_use(args.target)
    if args.command == "rename":
        return command_rename(args.target, args.title)
    if args.command == "archive":
        return command_archive(args.target)
    if args.command == "restore":
        return command_restore(args.target)
    if args.command == "delete":
        return command_delete(args.target, args.confirm)
    if args.command == "history-path":
        return command_history_path(args.session)
    if args.command == "touch":
        return command_touch(args.session)
    raise CliError("invalid_command", f"unknown command {args.command}")


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        with state_lock():
            payload = dispatch(args)
    except CliError as exc:
        print(json.dumps({"ok": False, "error": exc.code, "detail": exc.detail}))
        raise SystemExit(1)
    except OSError as exc:
        print(json.dumps({"ok": False, "error": "io_error", "detail": str(exc)}))
        raise SystemExit(1)
    print(json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    main()
