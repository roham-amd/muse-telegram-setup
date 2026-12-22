import { senderOf, chatOf, commandForText } from "./util.js";
import { tg } from "./telegram.js";
import { screenCacheKey, lookupCache } from "./cache.js";
import { getSetting, setSetting, readPauseState } from "./settings.js";
import { ensureSchema } from "./schema.js";
import { handleRecoveryCallback } from "./recovery.js";
import { handleFastPath } from "./fastpath.js";

export async function handleTelegramWebhook(req, env, ctx) {
      if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await req.json().catch(() => null);
      if (!update || typeof update.update_id !== "number") return new Response("ok");

      const sender = senderOf(update);
      const chat = chatOf(update);
      const isOwner = sender && String(sender.id) === String(env.OWNER_ID);

      if (!isOwner) {
        if (chat?.type === "private" && sender) {
          await tg(env, "sendMessage", { chat_id: chat.id, text: "This is a private bot." });
        }
        return new Response("ok");
      }

      await ensureSchema(env);

      if (update.callback_query && chat?.type === "private") {
        const callbackData = String(update.callback_query.data ?? "");
        if (callbackData.startsWith("rq:") || callbackData.startsWith("ro:")) {
          await handleRecoveryCallback(env, update.callback_query, chat);
          return new Response("ok");
        }
      }

      const messageText = update.message?.text ?? "";
      const command = commandForText(messageText);
      let queueInserted = false;
      if (chat?.type === "private") {
        const queued = await env.DB.prepare("SELECT update_id FROM queue WHERE update_id = ?")
          .bind(update.update_id).first();
        if (queued) return new Response("ok");
        const claimed = await env.DB.prepare(
          "INSERT OR IGNORE INTO tg_seen (update_id, seen_at) VALUES (?, ?)"
        ).bind(update.update_id, new Date().toISOString()).run();
        if (!claimed?.meta?.changes) return new Response("ok");
        let handled = false;
        try {
          const pauseState = await readPauseState(env);
          handled = await handleFastPath(env, update, sender, chat, pauseState);
        } catch (err) {
          await env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?")
            .bind(update.update_id).run().catch(() => {});
          throw err;
        }
        if (handled) return new Response("ok");
        let payload = update;
        if (update.message || update.edited_message) {
          const activeSessionId = await getSetting(env, "fp_active_session");
          if (activeSessionId) payload = { ...update, fastpath_session_id: activeSessionId };
        }
        try {
          const results = await env.DB.batch([
            env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?").bind(update.update_id),
            env.DB.prepare(
              `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command)
               VALUES (?, ?, ?, 'pending', ?, ?, ?)`
            ).bind(
              update.update_id,
              JSON.stringify(payload),
              new Date().toISOString(),
              sender?.id ?? null,
              chat?.type ?? null,
              command,
            ),
          ]);
          queueInserted = !!(results?.[1]?.meta?.changes);
        } catch (err) {
          await env.DB.prepare("DELETE FROM tg_seen WHERE update_id = ?")
            .bind(update.update_id).run().catch(() => {});
          throw err;
        }
      } else {
        const inserted = await env.DB.prepare(
          `INSERT OR IGNORE INTO queue (update_id, payload, received_at, status, sender_id, chat_type, command)
           VALUES (?, ?, ?, 'pending', ?, ?, ?)`
        ).bind(
          update.update_id,
          JSON.stringify(update),
          new Date().toISOString(),
          sender?.id ?? null,
          chat?.type ?? null,
          command,
        ).run();
        queueInserted = !!inserted?.meta?.changes;
      }
      if (!queueInserted) return new Response("ok");

      let ackMessageId = null;
      if (chat && chat.type === "private") {
        const pause = await readPauseState(env);
        if (pause.paused) {
          // Held while paused: no normal ack/menu/cache; one notice per pause episode.
          if (update.callback_query) {
            await tg(env, "answerCallbackQuery", {
              callback_query_id: update.callback_query.id,
              text: "Paused — queued",
            });
          }
          if (!pause.noticeSent) {
            await tg(env, "sendMessage", {
              chat_id: chat.id,
              text: "⏸ Paused — queued. Send /resume to continue.",
            });
            await setSetting(env, "paused_notice_sent", "1");
          }
        } else if (update.callback_query) {
          const cb = update.callback_query;
          const data = String(cb.data ?? "");
          if (data.startsWith("menu:")) {
            await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Working on it…" });
            const action = data.slice("menu:".length);
            const cached = await lookupCache(env, action);
            if (cb.message) {
              if (cached) {
                await tg(env, "editMessageText", {
                  chat_id: chat.id,
                  message_id: cb.message.message_id,
                  text: cached.text,
                  parse_mode: "HTML",
                  reply_markup: cached.reply_markup ?? undefined,
                });
              } else {
                await tg(env, "editMessageText", {
                  chat_id: chat.id,
                  message_id: cb.message.message_id,
                  text: "⏳ Loading…",
                  parse_mode: "HTML",
                });
              }
            }
          } else {
            await tg(env, "answerCallbackQuery", {
              callback_query_id: cb.id,
              text: "Got it — working on it.",
            });
          }
        } else if (update.message) {
          ctx.waitUntil(tg(env, "sendChatAction", { chat_id: chat.id, action: "typing" }));
          const key = screenCacheKey(messageText);
          const cached = key ? await lookupCache(env, key) : null;
          if (cached) {
            const params = {
              chat_id: chat.id,
              text: cached.text,
              parse_mode: "HTML",
            };
            if (cached.reply_markup) params.reply_markup = cached.reply_markup;
            const sent = await tg(env, "sendMessage", params);
            ackMessageId = sent?.result?.message_id ?? null;
          } else {
            const sent = await tg(env, "sendMessage", {
              chat_id: chat.id,
              text: "⏳ Got it — working on it.",
            });
            ackMessageId = sent?.result?.message_id ?? null;
          }
        }
      }

      if (ackMessageId !== null) {
        await env.DB.prepare("UPDATE queue SET ack_message_id = ? WHERE update_id = ?")
          .bind(ackMessageId, update.update_id).run();
      }
      return new Response("ok");
}
