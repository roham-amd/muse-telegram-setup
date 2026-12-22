# Muse Telegram Setup — راهنمای فارسی

**تلگرام را به کنترل‌پنل اصلی Muse خود تبدیل کنید.**

این مخزن یک بات تلگرام، یک اسکریپت واسط برای Muse و یک Cloudflare Worker (روی **پلن رایگان** Worker + D1) را کنار هم می‌گذارد تا پیام‌ها، دکمه‌ها و یادآوری‌های تلگرام سریع تأیید شوند، در صف مطمئن ذخیره شوند و بدون سرویس پولی پردازش شوند.

> نسخه فعلی: **v1.0.0** — جزئیات تغییرات در [`CHANGELOG.md`](CHANGELOG.md).

## چه چیزی فراهم می‌کند؟

- **تأیید فوری و منوهای کش‌شده** — Worker بلافاصله پاسخ/منو/صفحه‌های Today، Tasks، Chats، Approvals و Status را نشان می‌دهد.
- **صف مطمئن روی D1** — claim اتمیک با claim token، lease، retry با backoff، dead-letter، sweeper دقیقه‌ای و نگهداری/پاک‌سازی خودکار.
- **Outbound پایدار** — ارسال و ویرایش متن با idempotency key، retry و supersede؛ متن زمان‌بندی‌شده با `--send-at` توسط cron ورکر حتی وقتی Muse خاموش است ارسال می‌شود.
- **مسیر سریع بدون AI** — منو، `/help`، `/status`، `/pending`، `/pause`، `/resume`، مدیریت چت‌های تلگرام و تصمیم‌های چت‌محور در Worker پردازش می‌شوند و بدون صف شدن برای Muse اجرا می‌شوند؛ جزئیات در [`docs/NO_AI_ACTIONS.md`](docs/NO_AI_ACTIONS.md).
- **کنترل pause/resume توسط Worker** — `/pause` و `/resume` در مسیر سریع Worker انجام می‌شوند و وارد صف نمی‌شوند؛ پیام‌ها نگه داشته می‌شوند و `/status` در حالت pause در Worker پاسخ داده می‌شود.
- **پزشک و عیب‌یابی** — `relay.py doctor` وجود secretها (بدون نمایش مقدار)، owner lock، وضعیت schema، تازگی cron، هویت بات، webhook و دستورات بات را بررسی می‌کند.
- **Trace و correlation** — کلیدهای outbound با شکل `u:<update_id>:...` به‌طور خودکار `correlation_id` می‌گیرند؛ `relay.py trace u:<id>` خط زمانی صف/outbound/action را نشان می‌دهد.
- **دفتر اقدام‌ها (Action Ledger)** — ثبت `started`/`succeeded`/`failed`/`unknown` برای اثرات جانبی بیرون از Worker تا retry دوباره آن‌ها را اجرا نکند. این دفتر جایگزین idempotency خود سرویس‌های بیرونی نیست.
- **دکمه‌های بازیابی** — کارت‌های dead و اعلان‌های خطای outbound دکمه‌های Retry / Details / Discard دارند؛ Worker آن‌ها را فقط برای مالک در چت خصوصی و بدون قرار دادن در صف پردازش می‌کند.
- **تمدید lease** — `relay.py renew --token <claim_token>` برای کارهای طولانی‌تر از ۳۰ دقیقه.
- **رندر Markdown** — تبدیل امن Markdown به HTML تلگرام با `--markdown` و تقسیم متن با `relay.py markdown`.
- **چت‌های چندگانه تلگرام (sessionها)** — چند چت نام‌دار در بات با تاریخچهٔ جداگانه؛ دکمهٔ `💬 Chats` و `/chats` امکان ساخت، جابه‌جایی، تغییر نام، آرشیو/بازگردانی و حذف با تأیید (و پاک‌سازی تاریخچه از طریق صف ساختاریافته) را می‌دهند. تاریخچهٔ قدیمی `history.jsonl` به session اول «Main» منتقل می‌شود؛ فرادادهٔ sessionها و انتخاب‌های در انتظار در D1 همگام می‌شوند و پیام‌های خصوصی صف‌شده `fastpath_session_id` را همراه دارند. چت‌های اپ Muse زیر دکمهٔ `Muse app chats` و دستورهای `/app*` باقی می‌مانند.

## شروع سریع

1. یک بات تلگرام از [@BotFather](https://t.me/BotFather) بسازید و توکن را فقط در جای امن نگه دارید (هرگز در چت یا لاگ نگذارید).
2. فایل [`PROMPT_FOR_YOUR_MUSE.md`](PROMPT_FOR_YOUR_MUSE.md) را همراه این مخزن به Muse بدهید تا کانکتورها، skill و job زمان‌بندی‌شده را نصب و راه‌اندازی کند.
3. Worker و D1 را طبق [`SETUP.md`](SETUP.md) روی پلن رایگان Cloudflare بسازید. در صورت امکان اولین deploy را با `npx cf deploy --secrets-file .dev.vars` انجام دهید؛ برای داشبورد فایل `relay/worker.bundle.js` را paste کنید. متغیرها/secrets: `BOT_TOKEN`، `WEBHOOK_SECRET`، `RELAY_API_KEY`، `OWNER_ID` و Cron Trigger با `* * * * *`.
4. فقط آدرس Worker را به Muse بدهید تا `/setup` را اجرا کند، credential را ثبت کند و job را روی حالت `claim`/`ack` ببرد.
5. بعد از اولین اجرای cron (حداکثر حدود یک دقیقه) دستور زیر را اجرا کنید:

```bash
python3 ~/workspace/custom-connectors/custom.telegram-relay/bin/relay.py doctor
```

همه بررسی‌ها باید `ok: true` باشند. سپس در تلگرام `/menu` بفرستید و یک دکمه را لمس کنید (تست زنده‌ای که doctor فقط دستور آن را نشان می‌دهد).

## دستورهای روزمره

- `/menu`، `/today`، `/tasks`، `/chats`، `/pending`، `/status`
- چت‌های تلگرام (sessionها): `/newchat Title | first task`، `/chat 1`، `/renamechat 1 | New name`، `/archivechat 1`، `/restorechat 1`، `/deletechat 1` (حذف با تأیید و برگشت‌ناپذیر)
- چت‌های اپ Muse: `/appchats`، `/appchat 1`، `/appsend 1 message`، `/appnew Title`، `/apprename 1 | New name`، `/apparchive 1`، `/apprestore 1`، `/appdelete 1`
- `/tgchats`، `/tgchat 1`
- `/pause`، `/resume`، `/help`

دستورهای عملیاتی:

```bash
relay.py doctor
relay.py status
relay.py trace u:<update_id>
relay.py actions --update-id <update_id>
relay.py renew --token <claim_token>
relay.py outbound text --idempotency-key reminder:1 --text "یادآوری" --send-at 2026-12-23T09:00:00Z
```

## معماری در یک نگاه

```text
Telegram → Cloudflare Worker (فوری ack/منو/pause) → D1 queue
D1 queue → Muse scheduled job/wake hook → claim/ack/fail/outbound
Muse outbound (متن/ویرایش/زمان‌بندی‌شده) → Cloudflare Worker → Telegram
Worker Cron (* * * * *) → retry، اعلان‌ها، بازیابی، پاک‌سازی
```

- Worker، D1 و Cron همگی در **پلن رایگان** Cloudflare کار می‌کنند (سهمیه ۱۰۰٬۰۰۰ درخواست در روز و ۵۰ subrequest در هر اجرا).
- رسانه (عکس، ویدیو، فایل، ویس) فعلاً از طریق کانکتور بات تلگرام ارسال می‌شود؛ صف outbound ورکر برای متن و ویرایش است.
- گزینه‌های آینده (R2 برای رسانه، صف فایل محلی بدون Cloudflare، چند‌کاربره، اولویت/لغو) عمداً فعلاً پیاده نشده‌اند: [`docs/ALTERNATIVES.md`](docs/ALTERNATIVES.md).

## امنیت

- فقط مالک (`OWNER_ID`) می‌تواند بات را کنترل کند؛ دیگران در چت خصوصی پاسخ کوتاه «بات خصوصی است» می‌گیرند و وارد صف نمی‌شوند.
- همه endpointهای مدیریتی به جز `/health` و `/telegram` (با secret هدر تلگرام) و `/wake-check` (با کلید wake) نیاز به `Authorization: Bearer <RELAY_API_KEY>` دارند.
- `/doctor` هرگز مقدار secretها را برنمی‌گرداند. `/status` متن پیام‌ها را ندارد؛ `/queue` و `/trace` محتوای تشخیصی دارند و فقط با bearer در دسترس‌اند.
- توکن‌ها، کلیدها و claim tokenها را در چت، لاگ، تاریخچه یا مخزن قرار ندهید.
- جزئیات کامل: [`SECURITY.md`](SECURITY.md).

## مستندات

- [`README.md`](README.md) — معرفی کامل انگلیسی
- [`SETUP.md`](SETUP.md) — راه‌اندازی گام‌به‌گام، حالت hook اختیاری، عیب‌یابی
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — معماری، وضعیت‌ها، APIها و مدل داده
- [`docs/DEMO.md`](docs/DEMO.md) — دموی رایگان 1.0.0
- [`connectors/custom.telegram-relay/CONNECTOR.md`](connectors/custom.telegram-relay/CONNECTOR.md) — دستورهای کامل relay
- [`CHANGELOG.md`](CHANGELOG.md) — تغییرات نسخه‌ها
- [`LICENSE`](LICENSE) — مجوز MIT

## مشارکت

مشارکت‌ها خوش‌آمدند؛ قبل از ارسال PR [`CONTRIBUTING.md`](CONTRIBUTING.md) و [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) را بخوانید و تست‌های Node و Python را اجرا کنید:

```bash
npm test
python -m unittest discover -s tests/python -v
```
