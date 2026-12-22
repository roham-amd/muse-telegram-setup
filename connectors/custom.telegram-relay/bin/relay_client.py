"""Authenticated Cloudflare Worker request helpers."""

import hashlib
import json
import os
import sys
import urllib.error
import urllib.request

from dynamic_credentials import add_surrogate_to_request, read_json_response

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")

def request(base, host, method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"content-type": "application/json", "user-agent": "Muse-Telegram-Relay/1.0"})
    add_surrogate_to_request(req, "custom.telegram-relay", allowed_hosts=[host])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as response:
            data = read_json_response(response)
            print(json.dumps(data))
            return data
    except urllib.error.HTTPError as e:
        try:
            error_body = e.read().decode(errors="replace")[:500]
        finally:
            e.close()
        print(json.dumps({"ok": False, "status": e.code, "error": error_body}))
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

def hash_key_file(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            key = handle.read().strip()
    except (OSError, UnicodeDecodeError):
        print(json.dumps({"ok": False, "error": "cannot read --hash-file"}), file=sys.stderr)
        raise SystemExit(1)
    if not key:
        print(json.dumps({"ok": False, "error": "--hash-file is empty"}), file=sys.stderr)
        raise SystemExit(1)
    return hashlib.sha256(key.encode("utf-8")).hexdigest()
