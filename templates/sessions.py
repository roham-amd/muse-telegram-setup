#!/usr/bin/env python3
"""Manage Telegram-side chat sessions for the Muse Telegram bot."""

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from sessions_store import (  # noqa: F401 (re-exported for callers/tests)
    LOCK_POLL_SECONDS,
    LOCK_TIMEOUT_SECONDS,
    SESSIONS_DIR,
    STATE_NAME,
    CliError,
    active_session,
    base_dir,
    clean_title,
    ensure_bootstrapped,
    history_path,
    load_state,
    lock_path,
    next_active_candidate,
    now_iso,
    public_session,
    resolve_session,
    save_state,
    state_lock,
    state_path,
)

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
