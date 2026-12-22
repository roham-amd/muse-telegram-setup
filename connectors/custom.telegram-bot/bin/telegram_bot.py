#!/usr/bin/env python3
"""Call the Telegram Bot API for the user's personal bot.

The bot token never appears here. It is supplied as a surrogate by
dynamic_credentials and swapped in only on requests to api.telegram.org.
"""

import argparse
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.request
from urllib.parse import quote
import uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry, read_json_response

CREDENTIAL = "custom.telegram-bot"
HOST = "api.telegram.org"
METHOD_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*$")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def url_with_surrogate(template):
    """Insert the credential surrogate into a URL template.

    The surrogate must stay unquoted in the path. Quoting it (turning its
    colons into %3A) prevented the credential swap and Telegram returned
    404, while the unquoted form reached Telegram as a well-formed token.
    """
    entry = dynamic_credential_entry(CREDENTIAL)
    placement = entry.get("placement")
    if not (isinstance(placement, dict) and "url_path_segment" in placement):
        raise SystemExit(f"credential is not url_path_segment: {placement!r}")
    return template.replace("{}", str(entry["surrogate"]).strip(), 1)


def api_url(method):
    if not METHOD_RE.match(method):
        raise SystemExit(f"invalid Bot API method: {method!r}")
    return url_with_surrogate(f"https://{HOST}/bot{{}}/{method}")


def safe_upload_filename(path):
    name = os.path.basename(path)
    return re.sub(r'[\r\n"]', "_", name)


def file_url(file_path):
    # file_path comes from Telegram's getFile result.
    segments = [segment for segment in file_path.lstrip("/").split("/") if segment]
    if ".." in segments:
        raise SystemExit("invalid file_path from Telegram")
    encoded = "/".join(quote(segment, safe="") for segment in segments)
    return url_with_surrogate(f"https://{HOST}/file/bot{{}}/{encoded}")


def open_request(request, timeout=60):
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            return read_json_response(response)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(body)
        except json.JSONDecodeError:
            payload = {"ok": False, "error_code": exc.code, "description": body[:500]}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        raise SystemExit(1)


def call(method, params=None, timeout=60):
    data = json.dumps(params or {}).encode("utf-8")
    request = urllib.request.Request(
        api_url(method),
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    return open_request(request, timeout=timeout)


def parse_params(raw):
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"--params is not valid JSON: {exc}")
    if not isinstance(value, dict):
        raise SystemExit("--params must be a JSON object")
    return value


def print_json(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def cmd_call(args):
    print_json(call(args.method, parse_params(args.params), timeout=args.timeout))


def cmd_upload(args):
    params = parse_params(args.params)
    path = os.path.expanduser(args.file)
    if not os.path.isfile(path):
        raise SystemExit(f"file not found: {path}")
    boundary = f"----muse-{uuid.uuid4().hex}"
    chunks = []
    for key, value in params.items():
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode())
        chunks.append((value if isinstance(value, str) else json.dumps(value)).encode())
        chunks.append(b"\r\n")
    filename = safe_upload_filename(path)
    content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    chunks.append(f"--{boundary}\r\n".encode())
    chunks.append(
        f'Content-Disposition: form-data; name="{args.field}"; filename="{filename}"\r\n'.encode()
    )
    chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode())
    with open(path, "rb") as handle:
        chunks.append(handle.read())
    chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    request = urllib.request.Request(
        api_url(args.method),
        data=b"".join(chunks),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    print_json(open_request(request, timeout=args.timeout))


def cmd_download(args):
    info = call("getFile", {"file_id": args.file_id})
    result = info.get("result") or {}
    file_path = result.get("file_path")
    if not info.get("ok") or not file_path:
        print_json(info)
        raise SystemExit(1)
    request = urllib.request.Request(file_url(file_path), method="GET")
    opener = urllib.request.build_opener(NoRedirect())
    destination = os.path.expanduser(args.destination)
    os.makedirs(os.path.dirname(os.path.abspath(destination)), exist_ok=True)
    try:
        with opener.open(request, timeout=args.timeout) as response:
            data = response.read()
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"download failed with HTTP {exc.code}")
    with open(destination, "wb") as handle:
        handle.write(data)
    print_json({"ok": True, "destination": destination, "bytes": len(data),
                "file_size": result.get("file_size")})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("call", help="Call any Bot API method with a JSON params object")
    p.add_argument("method")
    p.add_argument("--params", default="{}")
    p.add_argument("--timeout", type=int, default=60)
    p.set_defaults(func=cmd_call)

    p = sub.add_parser("upload", help="Call a Bot API method uploading one local file")
    p.add_argument("method")
    p.add_argument("--field", required=True, help="Form field, such as photo, document, audio, video or voice")
    p.add_argument("--file", required=True)
    p.add_argument("--params", default="{}")
    p.add_argument("--timeout", type=int, default=120)
    p.set_defaults(func=cmd_upload)

    p = sub.add_parser("download", help="Download a file by Telegram file_id")
    p.add_argument("file_id")
    p.add_argument("destination")
    p.add_argument("--timeout", type=int, default=120)
    p.set_defaults(func=cmd_download)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
