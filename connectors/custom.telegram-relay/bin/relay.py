#!/usr/bin/env python3
"""Call Your Cloudflare Telegram relay queue with the stored relay key."""
import argparse, hashlib, json, re, sys, urllib.error, urllib.parse, urllib.request
from pathlib import Path
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://YOUR_WORKER_HOST"
HOST = "YOUR_WORKER_HOST"
ACTION_STATUSES = ["started", "succeeded", "failed", "unknown"]
TELEGRAM_TEXT_LIMIT = 4096


def escape_html(text):
    return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def inline_markdown(text):
    placeholders = []

    def stash(value):
        placeholders.append(value)
        return f"\x00{len(placeholders) - 1}\x00"

    def code_repl(match):
        return stash(f"<code>{escape_html(match.group(1))}</code>")

    text = re.sub(r"`([^`]+)`", code_repl, text)
    text = escape_html(text)

    def link_repl(match):
        url = match.group(2).replace('"', "&quot;")
        return f'<a href="{url}">{match.group(1)}</a>'

    text = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", link_repl, text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"__(.+?)__", r"<b>\1</b>", text)
    text = re.sub(r"~~(.+?)~~", r"<s>\1</s>", text)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<i>\1</i>", text)
    text = re.sub(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)", r"<i>\1</i>", text)
    for index, value in enumerate(placeholders):
        text = text.replace(f"\x00{index}\x00", value)
    return text


def _table_separator(line):
    stripped = line.strip()
    if "|" not in stripped:
        return False
    cells = [cell.strip() for cell in stripped.strip("|").split("|")]
    return bool(cells) and all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells)


def markdown_to_telegram_html(text):
    lines = str(text).replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            i += 1
            code_lines = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            if i < len(lines):
                i += 1
            out.append("<pre><code>" + escape_html("\n".join(code_lines)) + "</code></pre>")
            continue
        if "|" in line and i + 1 < len(lines) and _table_separator(lines[i + 1]):
            header = [cell.strip() for cell in line.strip().strip("|").split("|")]
            i += 2
            rows = []
            while i < len(lines) and lines[i].strip() and "|" in lines[i]:
                rows.append([cell.strip() for cell in lines[i].strip().strip("|").split("|")])
                i += 1
            width_count = len(header)
            all_rows = [header] + [(row + [""] * width_count)[:width_count] for row in rows]
            widths = [max(len(row[col]) for row in all_rows) for col in range(width_count)]
            rendered = []
            for row_index, row in enumerate(all_rows):
                rendered.append(" | ".join(row[col].ljust(widths[col]) for col in range(width_count)))
                if row_index == 0:
                    rendered.append("-+-".join("-" * width for width in widths))
            out.append("<pre>" + escape_html("\n".join(rendered)) + "</pre>")
            continue
        heading = re.match(r"^\s{0,3}(#{1,6})\s+(.*)$", line)
        if heading:
            out.append("<b>" + inline_markdown(heading.group(2).strip()) + "</b>")
            i += 1
            continue
        if re.fullmatch(r"\s{0,3}([-*_])(?:\s*\1){2,}\s*", line):
            out.append("────────")
            i += 1
            continue
        quote = re.match(r"^\s{0,3}>\s?(.*)$", line)
        if quote:
            out.append("▎ " + inline_markdown(quote.group(1)))
            i += 1
            continue
        bullet = re.match(r"^(\s*)[-*+]\s+(.*)$", line)
        if bullet:
            out.append(bullet.group(1) + "• " + inline_markdown(bullet.group(2)))
            i += 1
            continue
        out.append(inline_markdown(line))
        i += 1
    return "\n".join(out)


def _split_oversized_line(line, limit):
    chunks = []
    current = ""
    for word in line.split(" "):
        candidate = word if not current else current + " " + word
        if len(candidate) <= limit:
            current = candidate
            continue
        if current:
            chunks.append(current)
            current = ""
        while len(word) > limit:
            chunks.append(word[:limit])
            word = word[limit:]
        current = word
    if current:
        chunks.append(current)
    return chunks


def _chunk_html_preserving_tags(html, limit):
    chunks = []
    buf = ""
    open_stack = []  # list of (open_tag, close_tag, tag_name)

    def closers(stack):
        return "".join(close_tag for _, close_tag, _ in reversed(stack))

    def openers(stack):
        return "".join(open_tag for open_tag, _, _ in stack)

    def flush():
        nonlocal buf
        if buf and buf != openers(open_stack):
            chunk = buf + closers(open_stack)
            if chunk.strip():
                chunks.append(chunk)
        buf = openers(open_stack)

    def add_text(piece):
        nonlocal buf
        remaining = piece
        while remaining:
            candidate = buf + remaining
            if len(candidate) + len(closers(open_stack)) <= limit:
                buf = candidate
                return
            if buf and buf != openers(open_stack):
                flush()
            available = limit - len(buf) - len(closers(open_stack))
            if available <= 0:
                raise ValueError("chunk limit is too small for the HTML tags in use")
            buf += remaining[:available]
            remaining = remaining[available:]
            if remaining:
                flush()

    for part in re.split(r"(<[^>]+>)", html):
        if not part:
            continue
        if part.startswith("<") and part.endswith(">"):
            if part.startswith("</"):
                tag_name_match = re.match(r"^</\s*([A-Za-z0-9]+)", part)
                tag_name = tag_name_match.group(1).lower() if tag_name_match else ""
                match_index = None
                for index in range(len(open_stack) - 1, -1, -1):
                    if open_stack[index][2] == tag_name:
                        match_index = index
                        break
                if match_index is None:
                    continue
                stack_after = open_stack[:match_index] + open_stack[match_index + 1:]
                if len(buf) + len(part) + len(closers(stack_after)) <= limit:
                    buf += part
                    open_stack[:] = stack_after
                else:
                    flush()
                    open_stack[:] = stack_after
                    buf = openers(open_stack)
                continue
            tag_name_match = re.match(r"^<\s*([A-Za-z0-9]+)", part)
            if not tag_name_match:
                continue
            tag_name = tag_name_match.group(1).lower()
            pair = (part, f"</{tag_name}>", tag_name)
            stack_after = open_stack + [pair]
            if len(buf) + len(part) + len(closers(stack_after)) > limit:
                flush()
            if len(buf) + len(part) + len(closers(stack_after)) > limit:
                raise ValueError("chunk limit is too small for the HTML tags in use")
            buf += part
            open_stack.append(pair)
            continue
        for atom in re.findall(r"\s*\S+\s*|\s+", part):
            add_text(atom)
    if buf and buf != openers(open_stack):
        chunk = buf + closers(open_stack)
        if chunk.strip():
            chunks.append(chunk)
    return chunks


def chunk_telegram_html(html, limit=TELEGRAM_TEXT_LIMIT):
    if not isinstance(limit, int) or limit <= 0:
        raise ValueError("limit must be a positive integer")
    html = str(html)
    if len(html) <= limit:
        return [html]
    if "<" in html:
        return _chunk_html_preserving_tags(html, limit)
    chunks = []
    current = ""

    def flush():
        nonlocal current
        if current:
            chunks.append(current)
            current = ""

    for paragraph in html.split("\n\n"):
        if not paragraph:
            continue
        joiner = "\n\n" if current else ""
        if len(current) + len(joiner) + len(paragraph) <= limit:
            current += joiner + paragraph
            continue
        flush()
        if len(paragraph) <= limit:
            current = paragraph
            continue
        pieces = []
        for line in paragraph.split("\n"):
            if len(line) <= limit:
                pieces.append(line)
            else:
                pieces.extend(_split_oversized_line(line, limit))
        for piece in pieces:
            if not piece:
                continue
            candidate = piece if not current else current + "\n" + piece
            if len(candidate) <= limit:
                current = candidate
            else:
                flush()
                current = piece
    flush()
    return chunks


def prepare_outbound_text(text, markdown):
    if not markdown:
        return text
    rendered = markdown_to_telegram_html(text)
    if len(rendered) > TELEGRAM_TEXT_LIMIT:
        print(json.dumps({
            "ok": False,
            "error": "markdown output exceeds 4096 characters; split it with relay.py markdown",
        }), file=sys.stderr)
        raise SystemExit(1)
    return rendered

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")

def request(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"content-type": "application/json", "user-agent": "Muse-Telegram-Relay/1.2"})
    add_surrogate_to_request(req, "custom.telegram-relay", allowed_hosts=[HOST])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as response:
            print(json.dumps(read_json_response(response)))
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
    elif args.command == "setup":
        request("POST", "/setup", {})
    elif args.command == "teardown":
        request("POST", "/teardown", {})

if __name__ == "__main__":
    main()
