import { DatabaseSync } from "node:sqlite";
import worker, * as workerModule from "../../relay/worker.js";

const toPlainRows = (rows) => rows.map((row) => ({ ...row }));

export function createHarness(envOverrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const failKeys = new Set();
  const telegramCalls = [];
  const originalFetch = globalThis.fetch;
  let closed = false;

  class D1Statement {
    constructor(sql, params = []) {
      this._sql = sql;
      this._params = params;
    }

    bind(...args) {
      return new D1Statement(this._sql, args);
    }

    _checkFail() {
      if (!this._sql.toLowerCase().includes("settings")) return;
      for (const key of failKeys) {
        if (this._params.includes(key)) throw new Error("d1 down");
      }
    }

    async first(columnName) {
      this._checkFail();
      const row = sqlite.prepare(this._sql).get(...this._params);
      if (row === undefined || row === null) return null;
      const plain = { ...row };
      return columnName === undefined ? plain : (plain[columnName] ?? null);
    }

    async all() {
      this._checkFail();
      const results = toPlainRows(sqlite.prepare(this._sql).all(...this._params));
      return { success: true, results };
    }

    async run() {
      this._checkFail();
      const info = sqlite.prepare(this._sql).run(...this._params);
      return { success: true, meta: { changes: Number(info.changes) } };
    }
  }

  const DB = {
    prepare(sql) {
      return new D1Statement(sql);
    },
    async batch(statements) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const stmt of statements) {
          if (!(stmt instanceof D1Statement)) {
            throw new TypeError("batch expects prepared statements from DB.prepare");
          }
          stmt._checkFail();
          const prepared = sqlite.prepare(stmt._sql);
          const returnsRows = /^\s*(select|pragma|with|explain)\b/i.test(stmt._sql)
            || /\breturning\b/i.test(stmt._sql);
          if (returnsRows) {
            results.push({
              success: true,
              results: toPlainRows(prepared.all(...stmt._params)),
              meta: { changes: 0 },
            });
          } else {
            const info = prepared.run(...stmt._params);
            results.push({ success: true, meta: { changes: Number(info.changes) } });
          }
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        try { sqlite.exec("ROLLBACK"); } catch { /* ignore rollback failure */ }
        throw err;
      }
      return results;
    },
  };

  const env = {
    DB,
    BOT_TOKEN: "test-bot-token",
    WEBHOOK_SECRET: "hook-secret",
    RELAY_API_KEY: "relay-key",
    OWNER_ID: "42",
    ...envOverrides,
  };

  const makeContext = () => {
    const pending = [];
    const ctx = {
      waitUntil(promise) {
        pending.push(promise);
      },
      passThroughOnException() {},
    };
    return {
      ctx,
      async settle() {
        await Promise.allSettled(pending);
      },
    };
  };

  const defaultOnTelegram = () => ({
    status: 200,
    body: { ok: true, result: { message_id: 100 + telegramCalls.length } },
  });

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    const match = url.match(/^https:\/\/api\.telegram\.org\/bot[^/]+\/([^/?#]+)/);
    if (!match) throw new Error(`Unexpected fetch in offline tests: ${url}`);
    const method = match[1];
    const params = typeof init.body === "string" && init.body.length > 0
      ? JSON.parse(init.body)
      : undefined;
    telegramCalls.push({ method, params });
    const handler = harness.onTelegram ?? defaultOnTelegram;
    const result = await handler(method, params);
    const status = result?.status ?? 200;
    const body = result?.body ?? {};
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };

  async function api(method, path, { body, token = "relay-key" } = {}) {
    const headers = {};
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    const init = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const { ctx, settle } = makeContext();
    const res = await worker.fetch(new Request("https://relay.test" + path, init), env, ctx);
    const text = await res.text();
    await settle();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }
    return { status: res.status, data };
  }

  async function webhook(update, { secret = "hook-secret" } = {}) {
    const headers = { "content-type": "application/json" };
    if (secret !== null && secret !== undefined) {
      headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
    }
    const { ctx, settle } = makeContext();
    const res = await worker.fetch(
      new Request("https://relay.test/telegram", {
        method: "POST",
        headers,
        body: JSON.stringify(update),
      }),
      env,
      ctx,
    );
    const text = await res.text();
    await settle();
    return { status: res.status, text };
  }

  async function scheduled() {
    const { ctx, settle } = makeContext();
    await worker.scheduled({}, env, ctx);
    await settle();
  }

  function failSetting(key, enabled = true) {
    if (enabled) failKeys.add(key);
    else failKeys.delete(key);
  }

  async function ensureSchema() {
    await workerModule.ensureSchema(env);
  }

  function exec(sql, ...params) {
    const info = sqlite.prepare(sql).run(...params);
    return { changes: Number(info.changes) };
  }

  function query(sql, ...params) {
    return toPlainRows(sqlite.prepare(sql).all(...params));
  }

  function close() {
    if (closed) return;
    closed = true;
    globalThis.fetch = originalFetch;
    sqlite.close();
  }

  const harness = {
    env,
    api,
    webhook,
    scheduled,
    telegramCalls,
    onTelegram: undefined,
    worker,
    failSetting,
    ensureSchema,
    exec,
    query,
    close,
  };
  return harness;
}
