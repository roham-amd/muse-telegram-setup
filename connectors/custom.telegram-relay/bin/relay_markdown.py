"""Markdown to Telegram HTML rendering and chunking helpers."""

import json
import re
import sys

TELEGRAM_TEXT_LIMIT = 4096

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
