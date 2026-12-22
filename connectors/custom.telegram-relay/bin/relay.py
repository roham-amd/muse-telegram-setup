#!/usr/bin/env python3
"""Call Your Cloudflare Telegram relay queue with the stored relay key."""
import argparse, json, sys, urllib.error, urllib.request
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://YOUR_WORKER_HOST"
HOST = "YOUR_WORKER_HOST"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")

def call(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(BASE + path, data=data, method=method,
                                     headers={"content-type": "application/json", "user-agent": "Muse-Telegram-Relay/1.0"})
    add_surrogate_to_request(request, "custom.telegram-relay", allowed_hosts=[HOST])
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            print(json.dumps(read_json_response(response)))
    except urllib.error.HTTPError as e:
        print(json.dumps({"ok": False, "status": e.code, "error": e.read().decode(errors="replace")[:500]}))
        raise SystemExit(1)

def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("queue")
    sub.add_parser("setup")
    sub.add_parser("teardown")
    ack = sub.add_parser("ack")
    ack.add_argument("keys", nargs="+")
    cache = sub.add_parser("cache")
    cache.add_argument("key")
    cache.add_argument("--text", required=True)
    cache.add_argument("--reply-markup", default=None)
    args = parser.parse_args()
    if args.command == "queue":
        call("GET", "/queue")
    elif args.command == "setup":
        call("POST", "/setup", {})
    elif args.command == "teardown":
        call("POST", "/teardown", {})
    elif args.command == "ack":
        call("POST", "/ack", {"keys": args.keys})
    elif args.command == "cache":
        payload = {"key": args.key, "text": args.text}
        if args.reply_markup:
            payload["reply_markup"] = json.loads(args.reply_markup)
        call("POST", "/cache", payload)

if __name__ == "__main__":
    main()
