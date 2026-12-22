#!/usr/bin/env python3
"""Call Your Cloudflare Telegram relay queue with the stored relay key."""
import argparse, json, sys, urllib.error, urllib.parse, urllib.request
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://YOUR_WORKER_HOST"
HOST = "YOUR_WORKER_HOST"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")

def request(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"content-type": "application/json", "user-agent": "Muse-Telegram-Relay/1.1"})
    add_surrogate_to_request(req, "custom.telegram-relay", allowed_hosts=[HOST])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as response:
            print(json.dumps(read_json_response(response)))
    except urllib.error.HTTPError as e:
        print(json.dumps({"ok": False, "status": e.code, "error": e.read().decode(errors="replace")[:500]}))
        raise SystemExit(1)

def parse_json_object(raw, flag):
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        print(json.dumps({"ok": False, "error": f"{flag} must be valid JSON"}), file=sys.stderr)
        raise SystemExit(1)
    if not isinstance(value, dict):
        print(json.dumps({"ok": False, "error": f"{flag} must be a JSON object"}), file=sys.stderr)
        raise SystemExit(1)
    return value

def add_optional(payload, fields):
    for name, value in fields:
        if value is not None:
            payload[name] = value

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
    outbound_edit = outbound_sub.add_parser("edit")
    outbound_edit.add_argument("--idempotency-key", required=True)
    outbound_edit.add_argument("--message-id", type=int, required=True)
    outbound_edit.add_argument("--text", required=True)
    outbound_edit.add_argument("--reply-markup", default=None)
    outbound_edit.add_argument("--chat-id", default=None)
    outbound_edit.add_argument("--correlation-id", default=None)
    outbound_status = sub.add_parser("outbound-status")
    outbound_status.add_argument("key")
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
            "text": args.text,
        }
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
    elif args.command == "setup":
        request("POST", "/setup", {})
    elif args.command == "teardown":
        request("POST", "/teardown", {})

if __name__ == "__main__":
    main()
