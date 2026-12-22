#!/usr/bin/env python3
"""Call Your Cloudflare Telegram relay queue with the stored relay key."""
import argparse, contextlib, hashlib, json, os, re, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://YOUR_WORKER_HOST"
HOST = "YOUR_WORKER_HOST"
ACTION_STATUSES = ["started", "succeeded", "failed", "unknown"]
TELEGRAM_TEXT_LIMIT = 4096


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


def escape_html(text):
    return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _apply_emphasis(text):
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"__(.+?)__", r"<b>\1</b>", text)
    text = re.sub(r"~~(.+?)~~", r"<s>\1</s>", text)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<i>\1</i>", text)
    text = re.sub(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)", r"<i>\1</i>", text)
    return text


def inline_markdown(text):
    placeholders = []

    def token(index):
        return f"\uE000{index}\uE001"

    def stash(value):
        placeholders.append(value)
        return token(len(placeholders) - 1)

    def code_repl(match):
        return stash(f"<code>{escape_html(match.group(1))}</code>")

    text = re.sub(r"`([^`]+)`", code_repl, text)
    text = escape_html(text)

    def link_repl(match):
        label = _apply_emphasis(match.group(1))
        url = match.group(2).replace('"', "&quot;")
        return stash(f'<a href="{url}">{label}</a>')

    text = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", link_repl, text)
    text = _apply_emphasis(text)
    for index in range(len(placeholders) - 1, -1, -1):
        text = text.replace(token(index), placeholders[index])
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


def _apply_line_tags(stack, line):
    new_stack = list(stack)
    for part in re.split(r"(<[^>]+>)", line):
        if not part or not (part.startswith("<") and part.endswith(">")):
            continue
        if part.startswith("</"):
            match = re.match(r"^</\s*([A-Za-z0-9]+)", part)
            if not match:
                raise ValueError("unsupported closing tag in HTML chunking")
            tag_name = match.group(1).lower()
            if not new_stack or new_stack[-1][2] != tag_name:
                raise ValueError("unbalanced closing tag in HTML chunking")
            new_stack.pop()
        else:
            match = re.match(r"^<\s*([A-Za-z0-9]+)", part)
            if not match:
                raise ValueError("unsupported opening tag in HTML chunking")
            tag_name = match.group(1).lower()
            new_stack.append((part, f"</{tag_name}>", tag_name))
    return new_stack


def _closers(stack):
    return "".join(close_tag for _, close_tag, _ in reversed(stack))


def _openers(stack):
    return "".join(open_tag for open_tag, _, _ in stack)


def _chunk_html_by_lines(html, limit):
    chunks = []
    buf = ""
    open_stack = []
    has_line = False

    def flush_current():
        nonlocal buf, has_line
        if has_line:
            chunk = (buf + _closers(open_stack)).rstrip("\n")
            if chunk:
                chunks.append(chunk)
        buf = _openers(open_stack)
        has_line = False

    for line in html.split("\n"):
        trial_stack = _apply_line_tags(open_stack, line)
        joiner = "\n" if has_line else ""
        trial_buf = buf + joiner + line
        if len(trial_buf) + len(_closers(trial_stack)) <= limit:
            buf = trial_buf
            open_stack = trial_stack
            has_line = True
            continue
        if has_line:
            flush_current()
        trial_stack = _apply_line_tags(open_stack, line)
        trial_buf = buf + line
        if len(trial_buf) + len(_closers(trial_stack)) > limit:
            raise ValueError("a single line exceeds the chunk limit")
        buf = trial_buf
        open_stack = trial_stack
        has_line = True
    flush_current()
    return chunks


def chunk_telegram_html(html, limit=TELEGRAM_TEXT_LIMIT):
    if not isinstance(limit, int) or limit <= 0:
        raise ValueError("limit must be a positive integer")
    html = str(html)
    if len(html) <= limit:
        return [html]
    return _chunk_html_by_lines(html, limit)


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
