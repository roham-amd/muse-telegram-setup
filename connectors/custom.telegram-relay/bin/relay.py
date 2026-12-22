#!/usr/bin/env python3
"""Call Your Cloudflare Telegram relay queue with the stored relay key."""
import argparse, json, sys, urllib.parse
from pathlib import Path
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from dynamic_credentials import add_surrogate_to_request, read_json_response  # noqa: F401 (kept for compatibility)
from relay_client import NoRedirect, add_optional, hash_key_file, parse_json_object
from relay_client import request as _request
from relay_markdown import (
    TELEGRAM_TEXT_LIMIT,
    chunk_telegram_html,
    escape_html,
    markdown_to_telegram_html,
    prepare_outbound_text,
)
from relay_state import (
    atomic_write_json,
    read_json_file,
    sessions_state_lock,
    telegram_bot_dir,
)

BASE = "https://YOUR_WORKER_HOST"
HOST = "YOUR_WORKER_HOST"
ACTION_STATUSES = ["started", "succeeded", "failed", "unknown"]


def request(method, path, payload=None):
    return _request(BASE, HOST, method, path, payload)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("queue")
    claim = sub.add_parser("claim")
    claim.add_argument("--limit", type=int, default=None)
    ack = sub.add_parser("ack")
    ack.add_argument("--token", required=True)
    ack.add_argument("keys", nargs="+")
    fail = sub.add_parser("fail")
    fail.add_argument("--token", required=True)
    fail.add_argument("--error", required=True)
    fail.add_argument("keys", nargs="+")
    sub.add_parser("status")
    sub.add_parser("doctor")
    trace = sub.add_parser("trace")
    trace.add_argument("key")
    renew = sub.add_parser("renew")
    renew.add_argument("--token", required=True)
    renew.add_argument("keys", nargs="*")
    action_set = sub.add_parser("action-set")
    action_set.add_argument("--update-id", type=int, required=True)
    action_set.add_argument("--key", required=True)
    action_set.add_argument("--status", choices=ACTION_STATUSES, required=True)
    action_set.add_argument("--detail", default=None)
    actions_cmd = sub.add_parser("actions")
    actions_cmd.add_argument("--update-id", type=int, required=True)
    actions_cmd.add_argument("--key", default=None)
    markdown_cmd = sub.add_parser("markdown")
    markdown_source = markdown_cmd.add_mutually_exclusive_group(required=True)
    markdown_source.add_argument("--text", default=None)
    markdown_source.add_argument("--file", default=None)
    markdown_cmd.add_argument("--chunk-size", type=int, default=TELEGRAM_TEXT_LIMIT)
    cache = sub.add_parser("cache")
    cache.add_argument("key")
    cache.add_argument("--text", required=True)
    cache.add_argument("--reply-markup", default=None)
    cache.add_argument("--ttl-seconds", type=int, default=None)
    outbound = sub.add_parser("outbound")
    outbound_sub = outbound.add_subparsers(dest="outbound_command", required=True)
    outbound_text = outbound_sub.add_parser("text")
    outbound_text.add_argument("--idempotency-key", required=True)
    outbound_text.add_argument("--text", required=True)
    outbound_text.add_argument("--reply-markup", default=None)
    outbound_text.add_argument("--reply-to-message-id", type=int, default=None)
    outbound_text.add_argument("--chat-id", default=None)
    outbound_text.add_argument("--correlation-id", default=None)
    outbound_text.add_argument("--send-at", default=None)
    outbound_text.add_argument("--markdown", action="store_true")
    outbound_edit = outbound_sub.add_parser("edit")
    outbound_edit.add_argument("--idempotency-key", required=True)
    outbound_edit.add_argument("--message-id", type=int, required=True)
    outbound_edit.add_argument("--text", required=True)
    outbound_edit.add_argument("--reply-markup", default=None)
    outbound_edit.add_argument("--chat-id", default=None)
    outbound_edit.add_argument("--correlation-id", default=None)
    outbound_edit.add_argument("--markdown", action="store_true")
    outbound_status = sub.add_parser("outbound-status")
    outbound_status.add_argument("key")
    wake_key = sub.add_parser("wake-key")
    wake_key.add_argument("--hash-file", required=True)
    sub.add_parser("wake-key-clear")
    sync_sessions = sub.add_parser("sync-sessions")
    sync_sessions.add_argument("--file", default=str(telegram_bot_dir() / "sessions.json"))
    sync_sessions.add_argument("--replace", action="store_true", help="replace Worker sessions with this snapshot")
    sessions_cmd = sub.add_parser("sessions")
    sessions_cmd.add_argument("--write", action="store_true", help="mirror Worker sessions into sessions.json")
    sessions_cmd.add_argument("--file", default=str(telegram_bot_dir() / "sessions.json"))
    sync_pending = sub.add_parser("sync-pending")
    sync_pending.add_argument("--file", default=str(telegram_bot_dir() / "pending_actions.json"))
    pending_cmd = sub.add_parser("pending")
    pending_cmd.add_argument("--write", action="store_true", help="mirror Worker pending decisions into pending_actions.json")
    pending_cmd.add_argument("--file", default=str(telegram_bot_dir() / "pending_actions.json"))
    sub.add_parser("setup")
    sub.add_parser("teardown")
    args = parser.parse_args()
    if args.command == "queue":
        request("GET", "/queue")
    elif args.command == "claim":
        payload = {}
        add_optional(payload, [("limit", args.limit)])
        request("POST", "/claim", payload)
    elif args.command == "ack":
        request("POST", "/ack", {"keys": args.keys, "claim_token": args.token})
    elif args.command == "fail":
        error = parse_json_object(args.error, "--error")
        request("POST", "/fail", {"keys": args.keys, "claim_token": args.token, "error": error})
    elif args.command == "status":
        request("GET", "/status")
    elif args.command == "doctor":
        request("GET", "/doctor")
    elif args.command == "trace":
        request("GET", "/trace?key=" + urllib.parse.quote(args.key))
    elif args.command == "renew":
        payload = {"claim_token": args.token}
        if args.keys:
            payload["keys"] = args.keys
        request("POST", "/renew", payload)
    elif args.command == "action-set":
        payload = {
            "update_id": args.update_id,
            "action_key": args.key,
            "status": args.status,
        }
        if args.detail is not None:
            payload["detail"] = args.detail
        request("POST", "/action", payload)
    elif args.command == "actions":
        path = "/actions?update_id=" + urllib.parse.quote(str(args.update_id))
        if args.key is not None:
            path += "&action_key=" + urllib.parse.quote(args.key)
        request("GET", path)
    elif args.command == "markdown":
        if args.file is not None:
            try:
                raw = Path(args.file).read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                print(json.dumps({"ok": False, "error": "cannot read --file"}), file=sys.stderr)
                raise SystemExit(1)
        else:
            raw = args.text
        try:
            chunks = chunk_telegram_html(markdown_to_telegram_html(raw), args.chunk_size)
        except ValueError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
            raise SystemExit(1)
        print(json.dumps({"chunks": chunks}))
    elif args.command == "cache":
        payload = {"key": args.key, "text": args.text}
        if args.reply_markup is not None:
            payload["reply_markup"] = parse_json_object(args.reply_markup, "--reply-markup")
        add_optional(payload, [("ttl_seconds", args.ttl_seconds)])
        request("POST", "/cache", payload)
    elif args.command == "outbound":
        payload = {
            "type": args.outbound_command,
            "idempotency_key": args.idempotency_key,
            "text": prepare_outbound_text(args.text, args.markdown),
        }
        if args.outbound_command == "text" and args.send_at is not None:
            payload["send_at"] = args.send_at
        add_optional(payload, [
            ("message_id", getattr(args, "message_id", None)),
            ("reply_markup", parse_json_object(args.reply_markup, "--reply-markup")
             if args.reply_markup is not None else None),
            ("reply_to_message_id", getattr(args, "reply_to_message_id", None)),
            ("chat_id", args.chat_id),
            ("correlation_id", args.correlation_id),
        ])
        request("POST", "/outbound", payload)
    elif args.command == "outbound-status":
        request("GET", "/outbound?idempotency_key=" + urllib.parse.quote(args.key))
    elif args.command == "wake-key":
        request("POST", "/wake-key", {"hash": hash_key_file(args.hash_file)})
    elif args.command == "wake-key-clear":
        request("DELETE", "/wake-key")
    elif args.command == "sync-sessions":
        data = read_json_file(args.file, "--file")
        payload = dict(data)
        if args.replace:
            payload["replace"] = True
        request("POST", "/sync/sessions", payload)
    elif args.command == "sessions":
        data = request("GET", "/sync/sessions")
        if args.write:
            if not data or not data.get("synced"):
                print(json.dumps({"ok": False, "error": "sessions are not synced"}), file=sys.stderr)
                raise SystemExit(1)
            if not isinstance(data.get("active_id"), str) or not isinstance(data.get("next_number"), int) or not isinstance(data.get("sessions"), list):
                print(json.dumps({"ok": False, "error": "invalid sessions response"}), file=sys.stderr)
                raise SystemExit(1)
            path = Path(args.file)
            with sessions_state_lock(path.parent):
                current = read_json_file(path, "--file") if path.exists() else {}
                current.update({"version": 1, "active_id": data["active_id"],
                                "next_number": data["next_number"], "sessions": data["sessions"]})
                atomic_write_json(path, current)
    elif args.command == "sync-pending":
        data = read_json_file(args.file, "--file")
        actions = data.get("actions", {})
        if not isinstance(actions, dict):
            print(json.dumps({"ok": False, "error": "actions must be a JSON object"}), file=sys.stderr)
            raise SystemExit(1)
        request("POST", "/sync/pending", {"actions": actions})
    elif args.command == "pending":
        data = request("GET", "/sync/pending")
        if args.write:
            if not data or not data.get("synced"):
                print(json.dumps({"ok": False, "error": "pending actions are not synced"}), file=sys.stderr)
                raise SystemExit(1)
            actions = data.get("actions")
            if not isinstance(actions, dict):
                print(json.dumps({"ok": False, "error": "invalid pending response"}), file=sys.stderr)
                raise SystemExit(1)
            path = Path(args.file)
            current = read_json_file(path, "--file") if path.exists() else {}
            current["actions"] = actions
            atomic_write_json(path, current)
    elif args.command == "setup":
        request("POST", "/setup", {})
    elif args.command == "teardown":
        request("POST", "/teardown", {})

if __name__ == "__main__":
    main()
