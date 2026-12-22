// Telegram Bot API helpers.
export async function tgRequest(env, method, params, timeoutMs = 10000) {
  const controller = new AbortController();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("telegram request timed out"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: controller.signal,
        });
        let raw;
        try {
          raw = await r.text();
        } catch {
          // A stalled or broken response body is a network failure, not an HTTP response.
          return { httpStatus: null, body: null, networkError: true };
        }
        let body = null;
        try {
          const parsed = JSON.parse(raw);
          body = parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          body = null;
        }
        return { httpStatus: r.status, body, networkError: false };
      })(),
      timeout,
    ]);
  } catch {
    return { httpStatus: null, body: null, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function tg(env, method, params) {
  const { body } = await tgRequest(env, method, params);
  return body ?? { ok: false };
}
