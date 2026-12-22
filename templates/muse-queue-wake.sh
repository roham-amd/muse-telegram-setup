#!/usr/bin/env bash
# Muse wake hook template for the Muse Telegram relay (optional Phase 2).
#
# Install:
#   1. Copy to ~/workspace/telegram-bot/muse-queue-wake.sh (for example mode 700).
#   2. Replace YOUR_WORKER_HOST below with your Worker host (no scheme), for
#      example muse-telegram-relay.your-subdomain.workers.dev.
#   3. Register the hook from a hooks.*-capable Muse surface with
#      poll_interval_secs: 5 and script_timeout_secs: 15, then dry-run and
#      enable it. See SETUP.md "Optional hook mode".
#
# The raw wake key is read at runtime from ~/workspace/telegram-bot/wake.key
# (mode 600), with whitespace stripped to match the relay helper's stripped-file
# hash. It is never hard-coded, echoed, or logged. Keys must contain only
# URL/header-safe characters (letters, digits, and ._~+/=:-); the script validates
# the key before using it. curl reads the header from a config file on stdin so
# the key does not appear in curl argv either.
#
# Burst damping: before calling /wake-check, return silent if less than
# MUSE_WAKE_MIN_INTERVAL_SECS (default 20) have passed since the last successful
# wake. The local timestamp is stored under HATCH_HOOK_STATE_DIR (fallback
# ~/.muse-queue-wake) and is updated only when /wake-check returns "wake":true.
# This stops back-to-back wakes from serializing Muse workers.
#
# Dry run: the template treats HATCH_HOOK_DRY_RUN=1|true|yes (case-insensitive)
# as a dry run and returns silent without calling the Worker or updating local
# state, so a dry run does not consume the Worker's wake_at marker. The runtime's
# dry-run env var name and semantics are a setup-time verification item: Phase 0
# only confirmed that hooks.dry_run exists and that hook state writes are skipped
# on dry runs. Likewise, verify the runtime helper signatures (silent/wake/log)
# in hooks.dry_run during setup.

set -euo pipefail

source "$HATCH_HOOK_RUNTIME"

WORKER_HOST="YOUR_WORKER_HOST"
KEY_FILE="$HOME/workspace/telegram-bot/wake.key"
STATE_DIR="${HATCH_HOOK_STATE_DIR:-$HOME/.muse-queue-wake}"
STATE_FILE="$STATE_DIR/queue-wake-last-wake"
MIN_INTERVAL="${MUSE_WAKE_MIN_INTERVAL_SECS:-20}"

log_note() {
  # Short, non-secret diagnostic message; uses the runtime log helper when
  # present and always writes to stderr for hook logs.
  if declare -F log >/dev/null 2>&1; then
    log "$1" >/dev/null 2>&1 || true
  fi
  printf 'muse-queue-wake: %s\n' "$1" >&2
}

silent_exit() {
  silent "$1" "$2"
  exit 0
}

# Dry run: validate the hook contract without consuming a Worker wake marker.
# Confirm the runtime's dry-run env var name/semantics in hooks.dry_run (Phase 0
# only confirmed that hooks.dry_run exists and that hook state writes are skipped).
dry_run="$(printf '%s' "${HATCH_HOOK_DRY_RUN:-0}" | tr '[:upper:]' '[:lower:]')"
case "$dry_run" in
  1|true|yes)
    silent_exit "dry-run" '{"wake":false,"dry_run":true}'
    ;;
esac

# Split literal so a global find/replace of the placeholder in this file does
# not also overwrite this guard.
PLACEHOLDER_HOST="YOUR_WORKER""_HOST"
if [ -z "$WORKER_HOST" ] || [ "$WORKER_HOST" = "$PLACEHOLDER_HOST" ]; then
  log_note "worker host placeholder is not configured"
  silent_exit "not-configured" '{"wake":false}'
fi

if ! [[ "$MIN_INTERVAL" =~ ^[0-9]+$ ]]; then
  MIN_INTERVAL=20
fi

if [ ! -r "$KEY_FILE" ]; then
  silent_exit "no-key" '{"wake":false}'
fi

# Strip all whitespace; never print the key.
KEY="$(tr -d '[:space:]' < "$KEY_FILE")"
if [ -z "$KEY" ]; then
  silent_exit "no-key" '{"wake":false}'
fi
# Validate key characters so the header is safe in the curl stdin config.
case "$KEY" in
  *[!A-Za-z0-9._~+/=:-]*)
    log_note "wake key file contains unsupported characters"
    silent_exit "bad-key" '{"wake":false}'
    ;;
esac

mkdir -p "$STATE_DIR" 2>/dev/null || true

now="$(date +%s)"
if [ -f "$STATE_FILE" ]; then
  last="$(cat "$STATE_FILE" 2>/dev/null || true)"
  if [[ "$last" =~ ^[0-9]{1,12}$ ]] && [ "$MIN_INTERVAL" -gt 0 ]; then
    last_epoch=$((10#$last))
    if [ "$now" -ge "$last_epoch" ] && [ "$((now - last_epoch))" -lt "$MIN_INTERVAL" ]; then
      silent_exit "damped" '{"wake":false,"damped":true}'
    fi
  fi
fi

response=""
if response="$(
  printf 'header = "X-Muse-Wake-Key: %s"\n' "$KEY" |
    curl -fsS --proto '=https' --connect-timeout 2 --max-time 4 \
      -X POST -H 'Accept: application/json' -K - \
      "https://${WORKER_HOST}/wake-check" 2>/dev/null
)"; then
  if printf '%s' "$response" | grep -Eq '"wake"[[:space:]]*:[[:space:]]*true'; then
    now="$(date +%s)"
    if ! printf '%s\n' "$now" > "$STATE_FILE" 2>/dev/null; then
      log_note "could not write local wake state; burst damping may be inaccurate"
    fi
    wake "work-waiting" '{"wake":true}'
    exit 0
  fi
  silent_exit "no-work" '{"wake":false}'
else
  curl_status=$?
  log_note "wake-check failed (curl exit ${curl_status}); retrying next poll"
  silent_exit "wake-check-failed" '{"wake":false}'
fi
