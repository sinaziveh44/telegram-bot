// Telegram config shop — Cloudflare Workers + D1
// Configs are pre-made inventory. A config is reserved when an order is
// created, released on reject/cancel/expiry, and delivered after the admin
// approves the payment receipt.

const STATUS_FA = {
  pending_payment: "در انتظار پرداخت",
  receipt_sent: "رسید ارسال شده، در انتظار تأیید",
  approved_no_stock: "تأیید شده، در انتظار موجودی",
  delivered: "تحویل داده شده",
  rejected: "رد شده",
  cancelled: "لغو شده",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    env.WORKER_ORIGIN = url.origin;

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "telegram-config-shop" });
    }

    const subMatch = url.pathname.match(/^\/sub\/(\d+)\/([a-f0-9]+)$/);
    if (request.method === "GET" && subMatch) {
      return serveSubscription(env, Number(subMatch[1]), subMatch[2], request);
    }

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (env.WEBHOOK_SECRET) {
        const secret = request.headers.get("x-telegram-bot-api-secret-token");
        if (secret !== env.WEBHOOK_SECRET) return new Response("unauthorized", { status: 401 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("bad request", { status: 400 });
      }
      ctx.waitUntil(
        handleUpdate(env, update).catch((err) => console.error("handleUpdate failed", err))
      );
      return json({ ok: true });
    }

    // One-time setup: registers the webhook and bot commands with Telegram.
    // curl -X POST https://<worker>/setup -H "x-setup-secret: <WEBHOOK_SECRET>"
    if (request.method === "POST" && url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || request.headers.get("x-setup-secret") !== env.WEBHOOK_SECRET) {
        return new Response("unauthorized", { status: 401 });
      }
      const webhook = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      const commands = await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "شروع و منوی اصلی" },
          { command: "buy", description: "خرید کانفیگ" },
          { command: "myorders", description: "سفارش‌های من" },
          { command: "apps", description: "نرم‌افزارها" },
          { command: "support", description: "پشتیبانی" },
        ],
      });
      return json({ ok: true, webhook, commands });
    }

    return new Response("not found", { status: 404 });
  },

  // Release reservations that were never paid for.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(releaseExpiredReservations(env));
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) console.error(`Telegram ${method} failed`, data.description || res.status);
  return data;
}

function send(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

async function sendOrEdit(env, chatId, messageId, text, extra = {}) {
  if (messageId) {
    const edited = await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...extra,
    });
    if (edited.ok) return edited;
    // Editing fails for document/photo messages; replace them instead.
    await tg(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
  }
  return send(env, chatId, text, extra);
}

function keyboard(rows) {
  // Glassy colored buttons: blue for menus, green for positive actions,
  // red for destructive ones, plain (transparent) for back buttons.
  const styled = rows.map((row) =>
    row.map((btn) => {
      if (btn.style) return btn;
      const text = btn.text || "";
      if (text.includes("بازگشت") || text.includes("پلن‌ها")) return btn;
      if (text.includes("رد") && text.includes("❌")) return { ...btn, style: "danger" };
      if (
        text.includes("خرید") ||
        text.includes("دانلود") ||
        text.includes("تأیید") ||
        text.includes("پیام به پشتیبانی")
      )
        return { ...btn, style: "success" };
      return { ...btn, style: "primary" };
    })
  );
  return { reply_markup: { inline_keyboard: styled } };
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function priceFa(amount) {
  return `${Number(amount || 0).toLocaleString("fa-IR")} تومان`;
}

function normalizeDigits(text) {
  return String(text)
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
}

function adminIds(env) {
  return String(env.ADMIN_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
}

function isAdmin(env, userId) {
  return adminIds(env).includes(Number(userId));
}

async function upsertUser(env, from) {
  if (!from?.id) return;
  await env.DB.prepare(
    `INSERT INTO users (telegram_id, username, first_name) VALUES (?, ?, ?)
     ON CONFLICT(telegram_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name`
  )
    .bind(from.id, from.username || null, from.first_name || null)
    .run();
}

async function getSetting(env, key, fallback = "") {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row?.value ?? fallback;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
    .bind(key, value)
    .run();
}

async function getState(env, userId) {
  return env.DB.prepare("SELECT state, data FROM user_states WHERE telegram_id = ?")
    .bind(userId)
    .first();
}

async function setState(env, userId, state, data = "") {
  await env.DB.prepare(
    `INSERT INTO user_states (telegram_id, state, data, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(telegram_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = datetime('now')`
  )
    .bind(userId, state, String(data))
    .run();
}

async function clearState(env, userId) {
  await env.DB.prepare("DELETE FROM user_states WHERE telegram_id = ?").bind(userId).run();
}

function mainMenu(env) {
  return keyboard([
    [{ text: "🛒 خرید کانفیگ", callback_data: "plans" }],
    [{ text: "📱 نرم‌افزارها", callback_data: "apps" }],
    [
      { text: "📦 سفارش‌های من", callback_data: "myorders" },
      { text: "🛟 پشتیبانی", callback_data: "support" },
    ],
  ]);
}

async function showMainMenu(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  await send(
    env,
    chatId,
    "👋 درود بر شما، به ربات <b>skynet</b> خوش آمدید 💜\n\n📡 سرویس گذر از تحریم‌ها، ما اینجاییم تا شما را بدون هیچ محدودیتی به شبکه جهانی متصل کنیم 🙂\n\nاز منوی زیر انتخاب کنید:",
    mainMenu(env)
  );
}

async function showPlans(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const { results } = await env.DB.prepare(
    `SELECT p.*, COUNT(c.id) AS stock
       FROM plans p
       LEFT JOIN configs c ON c.plan_id = p.id AND c.status = 'available'
      WHERE p.active = 1
      GROUP BY p.id
      ORDER BY p.sort, p.id`
  ).all();

  if (!results.length) {
    await send(env, chatId, "فعلاً پلنی برای فروش فعال نیست. کمی بعد دوباره سر بزن.", mainMenu(env));
    return;
  }

  const rows = results.map((p) => [
    {
      text: `${p.title} — ${priceFa(p.price_toman)}${p.stock > 0 ? "" : " (ناموجود)"}`,
      callback_data: `plan:${p.id}`,
    },
  ]);
  rows.push([{ text: "⬅️ بازگشت", callback_data: "menu" }]);
  await send(env, chatId, "پلن موردنظرت رو انتخاب کن:", keyboard(rows));
}

async function showPlan(env, chatId, planId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const plan = await env.DB.prepare(
    `SELECT p.*, COUNT(c.id) AS stock
       FROM plans p
       LEFT JOIN configs c ON c.plan_id = p.id AND c.status = 'available'
      WHERE p.id = ? AND p.active = 1
      GROUP BY p.id`
  )
    .bind(planId)
    .first();

  if (!plan) {
    await send(env, chatId, "این پلن پیدا نشد یا غیرفعاله.", mainMenu(env));
    return;
  }

  const lines = [
    `<b>${esc(plan.title)}</b>`,
    plan.description ? esc(plan.description) : null,
    plan.data_gb ? `حجم: ${Number(plan.data_gb).toLocaleString("fa-IR")} گیگ` : null,
    plan.duration_days ? `مدت: ${Number(plan.duration_days).toLocaleString("fa-IR")} روز` : null,
    `قیمت: <b>${priceFa(plan.price_toman)}</b>`,
    plan.stock > 0 ? null : "❌ فعلاً ناموجود",
  ].filter(Boolean);

  const rows =
    plan.stock > 0
      ? [
          [{ text: "✅ خرید این پلن", callback_data: `buy:${plan.id}` }],
          [{ text: "⬅️ پلن‌ها", callback_data: "plans" }],
        ]
      : [[{ text: "⬅️ پلن‌ها", callback_data: "plans" }]];

  await send(env, chatId, lines.join("\n"), keyboard(rows));
}

// Atomically claim one available config for an order. Returns config id or null.
async function claimConfig(env, planId, orderId) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await env.DB.prepare(
      "SELECT id FROM configs WHERE plan_id = ? AND status = 'available' ORDER BY id LIMIT 1"
    )
      .bind(planId)
      .first();
    if (!row) return null;
    const result = await env.DB.prepare(
      "UPDATE configs SET status = 'reserved', order_id = ? WHERE id = ? AND status = 'available'"
    )
      .bind(orderId, row.id)
      .run();
    if (result.meta.changes === 1) return row.id;
  }
  return null;
}

async function releaseOrderConfig(env, orderId) {
  await env.DB.prepare(
    "UPDATE configs SET status = 'available', order_id = NULL WHERE order_id = ? AND status = 'reserved'"
  )
    .bind(orderId)
    .run();
}

async function createOrder(env, chatId, userId, planId, buyer = {}) {
  const plan = await env.DB.prepare("SELECT * FROM plans WHERE id = ? AND active = 1")
    .bind(planId)
    .first();
  if (!plan) {
    await send(env, chatId, "این پلن دیگه فعال نیست.", mainMenu(env));
    return;
  }

  const inserted = await env.DB.prepare(
    "INSERT INTO orders (user_id, plan_id, amount, status) VALUES (?, ?, ?, 'pending_payment')"
  )
    .bind(userId, plan.id, plan.price_toman)
    .run();
  const orderId = inserted.meta.last_row_id;

  const configId = await claimConfig(env, plan.id, orderId);
  if (!configId) {
    await env.DB.prepare("UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?")
      .bind(orderId)
      .run();
    await send(env, chatId, "متأسفانه موجودی این پلن همین الان تموم شد. یه پلن دیگه انتخاب کن.", mainMenu(env));
    return;
  }

  await env.DB.prepare("UPDATE orders SET config_id = ? WHERE id = ?").bind(configId, orderId).run();
  await setState(env, userId, "awaiting_receipt", orderId);

  const card = await getSetting(env, "payment_card", env.PAYMENT_CARD || "");
  const cardName = await getSetting(env, "payment_name", env.PAYMENT_NAME || "");
  const payText = await getSetting(env, "payment_text", "");

  const lines = [
    `سفارش <b>#${orderId}</b> ثبت شد و یک کانفیگ برات رزرو شد. ✅`,
    "",
    `پلن: <b>${esc(plan.title)}</b>`,
    `مبلغ قابل پرداخت: <b>${priceFa(plan.price_toman)}</b>`,
    "",
    card ? `شماره کارت:\n<code>${esc(card)}</code>` : "اطلاعات پرداخت هنوز تنظیم نشده؛ با پشتیبانی در تماس باش.",
    cardName ? `به نام: ${esc(cardName)}` : null,
    payText ? esc(payText) : null,
    "",
    "بعد از واریز، عکس رسید رو همین‌جا بفرست تا بعد از تأیید، کانفیگ خودکار برات ارسال بشه.",
    "رزرو کانفیگ تا ۲ ساعت معتبره.",
  ].filter((l) => l !== null);

  await send(
    env,
    chatId,
    lines.join("\n"),
    keyboard([[{ text: "❌ لغو سفارش", callback_data: `cancel_order:${orderId}` }]])
  );

  // Notify admins immediately when a purchase is requested.
  const buyerLabel = `${buyer.first_name || ""} ${buyer.username ? "@" + buyer.username : ""} (${userId})`.trim();
  for (const adminId of adminIds(env)) {
    if (adminId === userId) continue;
    await send(
      env,
      adminId,
      `🛒 <b>درخواست خرید جدید — سفارش #${orderId}</b>\nپلن: ${esc(plan.title)}\nمبلغ: ${priceFa(plan.price_toman)}\nخریدار: ${esc(buyerLabel)}\nوضعیت: در انتظار واریز و ارسال رسید`
    );
  }
}

async function submitReceipt(env, message, orderId) {
  const userId = message.from.id;
  const chatId = message.chat.id;
  const order = await env.DB.prepare(
    `SELECT o.*, p.title AS plan_title FROM orders o JOIN plans p ON p.id = o.plan_id
      WHERE o.id = ? AND o.user_id = ?`
  )
    .bind(orderId, userId)
    .first();

  if (!order || order.status !== "pending_payment") {
    await clearState(env, userId);
    await send(env, chatId, "سفارش فعالی برای ارسال رسید پیدا نشد.", mainMenu(env));
    return;
  }

  const photo = message.photo?.length ? message.photo[message.photo.length - 1].file_id : null;
  const receiptText = !photo && message.text ? message.text.slice(0, 1000) : null;

  await env.DB.prepare(
    `UPDATE orders SET status = 'receipt_sent', receipt_file_id = ?, receipt_text = ?, updated_at = datetime('now')
      WHERE id = ?`
  )
    .bind(photo, receiptText, orderId)
    .run();
  await clearState(env, userId);

  await send(
    env,
    chatId,
    `رسید سفارش <b>#${orderId}</b> دریافت شد. ✅\nبه محض تأیید پرداخت، کانفیگ همین‌جا برات ارسال می‌شه.`
  );

  const caption = [
    `🧾 رسید جدید — سفارش #${orderId}`,
    `پلن: ${order.plan_title}`,
    `مبلغ: ${priceFa(order.amount)}`,
    `خریدار: ${message.from.first_name || ""} ${message.from.username ? "@" + message.from.username : ""} (${userId})`,
    receiptText ? `متن رسید: ${receiptText}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const buttons = keyboard([
    [
      { text: "✅ تأیید و تحویل", callback_data: `admin:approve:${orderId}` },
      { text: "❌ رد پرداخت", callback_data: `admin:reject:${orderId}` },
    ],
  ]);

  for (const adminId of adminIds(env)) {
    if (photo) {
      await tg(env, "sendPhoto", { chat_id: adminId, photo, caption, ...buttons });
    } else {
      await send(env, adminId, esc(caption), buttons);
    }
  }
}

// Delivered subscription links go through this worker so clients (Hiddify,
// PattNG, v2rayNG) show the plan's real volume and expiry instead of
// "unlimited" from the upstream link.
async function subSignature(env, orderId, configId) {
  const data = new TextEncoder().encode(
    `${orderId}:${configId}:${env.WEBHOOK_SECRET || env.BOT_TOKEN || "skynet"}`
  );
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function deliveryLink(env, orderId, config) {
  const content = String(config.content || "").trim();
  if (!env.WORKER_ORIGIN || !/^https?:\/\//i.test(content)) return content;
  const sig = await subSignature(env, orderId, config.id);
  return `${env.WORKER_ORIGIN}/sub/${orderId}/${sig}#Skynet`;
}

async function serveSubscription(env, orderId, sig, request) {
  const row = await env.DB.prepare(
    `SELECT o.id, o.config_id, o.updated_at, o.usage_baseline, c.content,
            p.data_gb, p.duration_days, p.title AS plan_title
       FROM orders o
       JOIN configs c ON c.id = o.config_id
       JOIN plans p ON p.id = o.plan_id
      WHERE o.id = ? AND o.status = 'delivered'`
  ).bind(orderId).first();
  if (!row) return new Response("not found", { status: 404 });
  const expected = await subSignature(env, row.id, row.config_id);
  if (sig !== expected) return new Response("unauthorized", { status: 401 });

  const upstreamUrl = String(row.content || "").trim().split("\n")[0].trim();
  let body = "";
  let upload = 0;
  let download = 0;
  try {
    const upstream = await fetch(upstreamUrl, {
      headers: { "user-agent": request.headers.get("user-agent") || "v2rayNG/1.8.5" },
      redirect: "follow",
    });
    body = await upstream.text();
    const info = upstream.headers.get("subscription-userinfo") || "";
    for (const part of info.split(";")) {
      const [k, v] = part.split("=").map((x) => x && x.trim());
      if (k === "upload") upload = Number(v || 0);
      if (k === "download") download = Number(v || 0);
    }
  } catch {
    return new Response("upstream unavailable", { status: 502 });
  }

  // Usage starts from zero for each customer: remember the shared link's
  // total usage at first fetch and only report the increase since then.
  const currentUsage = upload + download;
  let baseline = row.usage_baseline;
  if (baseline === null || baseline === undefined) {
    baseline = currentUsage;
    await env.DB.prepare("UPDATE orders SET usage_baseline = ? WHERE id = ?")
      .bind(baseline, row.id)
      .run();
  }
  download = Math.max(currentUsage - baseline, 0);
  upload = 0;

  const total = Math.round(Number(row.data_gb || 0) * 1024 ** 3);
  const deliveredAt = Date.parse(String(row.updated_at).replace(" ", "T") + "Z") || Date.now();
  const expire = Math.floor(deliveredAt / 1000) + Number(row.duration_days || 30) * 86400;

  // Some clients (v2rayNG/PattNG) show usage from info entries inside the
  // subscription body. Replace the upstream "Unlimited" info entries with
  // one showing this plan's real volume and remaining days.
  try {
    const trimmed = body.trim();
    const isBase64 = /^[A-Za-z0-9+/=\s]+$/.test(trimmed) && !trimmed.includes("://");
    let text = trimmed;
    if (isBase64) {
      const bin = atob(trimmed.replace(/\s/g, ""));
      text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    }
    if (text.includes("://")) {
      const daysLeft = Math.max(Math.ceil((expire * 1000 - Date.now()) / 86400000), 0);
      const usedGb = (download / 1024 ** 3).toFixed(2);
      const remark = encodeURIComponent(
        `📊 حجم: ${usedGb} از ${row.data_gb} گیگ | ${daysLeft} روز باقی‌مانده`
      );
      const infoLine =
        `vless://00000000-0000-0000-0000-000000000000@0.0.0.0:1?encryption=none&type=ws#${remark}`;
      const lines = text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((l) => {
          let r = l;
          try { r = decodeURIComponent(l); } catch {}
          return !/remaining|unlimited|expire/i.test(r);
        });
      const out = [infoLine, ...lines].join("\n");
      body = isBase64
        ? btoa(String.fromCharCode(...new TextEncoder().encode(out)))
        : out;
    }
  } catch {}
  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "subscription-userinfo": `upload=${upload}; download=${download}; total=${total}; expire=${expire}`,
      "profile-title": "Skynet",
      "profile-update-interval": "12",
      "cache-control": "no-store",
    },
  });
}

async function deliverOrder(env, order) {
  let config = order.config_id
    ? await env.DB.prepare("SELECT * FROM configs WHERE id = ?").bind(order.config_id).first()
    : null;

  if (!config || config.status === "sold") {
    const claimedId = await claimConfig(env, order.plan_id, order.id);
    if (!claimedId) {
      await env.DB.prepare(
        "UPDATE orders SET status = 'approved_no_stock', updated_at = datetime('now') WHERE id = ?"
      )
        .bind(order.id)
        .run();
      return false;
    }
    await env.DB.prepare("UPDATE orders SET config_id = ? WHERE id = ?").bind(claimedId, order.id).run();
    config = await env.DB.prepare("SELECT * FROM configs WHERE id = ?").bind(claimedId).first();
  }

  await env.DB.prepare("UPDATE configs SET status = 'sold' WHERE id = ?").bind(config.id).run();
  await env.DB.prepare(
    "UPDATE orders SET status = 'delivered', updated_at = datetime('now') WHERE id = ?"
  )
    .bind(order.id)
    .run();

  await send(
    env,
    order.user_id,
    [
      `پرداخت سفارش <b>#${order.id}</b> تأیید شد. 🎉`,
      "",
      "کانفیگ شما (برای کپی روش بزنید):",
      `<code>${esc(await deliveryLink(env, order.id, config))}</code>`,
      "",
      "اگه توی اتصال مشکلی داشتی، از بخش پشتیبانی پیام بده.",
    ].join("\n"),
    keyboard([[{ text: "🏠 منوی اصلی", callback_data: "menu" }]])
  );
  return true;
}

async function approveOrder(env, adminChatId, orderId) {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first();
  if (!order) return "سفارش پیدا نشد.";
  if (order.status === "delivered") return "این سفارش قبلاً تحویل داده شده.";
  if (!["receipt_sent", "pending_payment", "approved_no_stock"].includes(order.status)) {
    return `وضعیت سفارش «${STATUS_FA[order.status] || order.status}» است و قابل تأیید نیست.`;
  }
  const delivered = await deliverOrder(env, order);
  if (!delivered) {
    await send(env, order.user_id, "پرداختت تأیید شد، ولی موجودی کانفیگ تموم شده. به محض شارژ موجودی، کانفیگ خودکار برات ارسال می‌شه.");
    return "پرداخت تأیید شد ولی موجودی نیست؛ با افزودن کانفیگ، تحویل خودکار انجام می‌شود.";
  }
  return `سفارش #${orderId} تأیید و کانفیگ تحویل داده شد. ✅`;
}

async function rejectOrder(env, orderId) {
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(orderId).first();
  if (!order) return "سفارش پیدا نشد.";
  if (order.status === "delivered") return "این سفارش قبلاً تحویل داده شده و قابل رد نیست.";
  await releaseOrderConfig(env, orderId);
  await env.DB.prepare(
    "UPDATE orders SET status = 'rejected', updated_at = datetime('now') WHERE id = ?"
  )
    .bind(orderId)
    .run();
  await send(
    env,
    order.user_id,
    `پرداخت سفارش <b>#${orderId}</b> تأیید نشد. اگه واریز انجام دادی، با پشتیبانی در تماس باش و رسید رو دوباره بفرست.`,
    keyboard([[{ text: "🏠 منوی اصلی", callback_data: "menu" }]])
  );
  return `سفارش #${orderId} رد شد و کانفیگ به موجودی برگشت.`;
}

async function showMyOrders(env, chatId, userId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.title AS plan_title FROM orders o JOIN plans p ON p.id = o.plan_id
      WHERE o.user_id = ? ORDER BY o.id DESC LIMIT 10`
  )
    .bind(userId)
    .all();

  if (!results.length) {
    await send(env, chatId, "هنوز سفارشی ثبت نکردی.", mainMenu(env));
    return;
  }

  const lines = results.map(
    (o) => `#${o.id} — ${esc(o.plan_title)} — ${priceFa(o.amount)}\nوضعیت: ${STATUS_FA[o.status] || o.status}`
  );
  const rows = results
    .filter((o) => o.status === "delivered")
    .map((o) => [{ text: `📋 دریافت دوباره کانفیگ #${o.id}`, callback_data: `resend:${o.id}` }]);
  rows.push([{ text: "⬅️ بازگشت", callback_data: "menu" }]);
  await send(env, chatId, `سفارش‌های اخیرت:\n\n${lines.join("\n\n")}`, keyboard(rows));
}

// App URLs may be "github:owner/repo:asset-suffix"; resolve to the latest
// release asset so download links never go stale.
async function resolveAppUrl(url) {
  const m = String(url || "").match(/^github:([^/]+)\/([^:]+):(.+)$/);
  if (!m) return url;
  const [, owner, repo, suffix] = m;
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
      headers: { "user-agent": "telegram-config-shop", accept: "application/vnd.github+json" },
    });
    const data = await res.json();
    const assets = (data.assets || []).filter(
      (a) => !a.name.includes("fdroid") && !a.name.toLowerCase().includes("beta")
    );
    const asset =
      assets.find((a) => a.name === suffix) ||
      assets.find((a) => a.name.endsWith(suffix));
    if (asset) return asset.browser_download_url;
  } catch {}
  return `https://github.com/${owner}/${repo}/releases/latest`;
}

const DEFAULT_APPS = [
  ["🦅 Skynet Eagle اندروید (Universal)", "https://github.com/sinaziveh44/telegram-bot/releases/download/skynet-eagle-v1.0.0/SkynetEagle_1.0.0_universal.apk", "برنامه رسمی اسکای‌نت با لوگوی عقاب سرسفید؛ نسخه یونیورسال، روی همه دستگاه‌های اندروید ۷ به بالا نصب می‌شود (حدود ۷۵ مگابایت)"],
  ["v2rayNG اندروید (Universal)", "github:2dust/v2rayNG:_universal.apk", "آخرین نسخه رسمی 2.3.15؛ یونیورسال، روی همه دستگاه‌های اندروید نصب می‌شود"],
  ["PattNG اندروید (Universal)", "github:patterniha/PattNG:_universal.apk", "آخرین نسخه رسمی 2.4.9-P88؛ یونیورسال، روی همه دستگاه‌های اندروید نصب می‌شود"],
  ["Hiddify اندروید (Universal)", "github:hiddify/hiddify-app:Hiddify-Android-universal.apk", "آخرین نسخه رسمی 6.4.0؛ یونیورسال، روی همه دستگاه‌های اندروید نصب می‌شود"],
  ["Happ Proxy اندروید", "github:Happ-proxy/happ-android:Happ.apk", "آخرین نسخه رسمی 4.13.0؛ فایل رسمی توسعه‌دهنده، روی اندروید ۷ به بالا نصب می‌شود"],
  ["Streisand آیفون", "https://apps.apple.com/us/app/streisand/id6450534064", "آخرین نسخه رسمی آیفون و آیپد از اپ‌استور"],
  ["Happ Proxy آیفون", "https://apps.apple.com/gh/app/happ-proxy-utility/id6504287215", "آخرین نسخه رسمی 6.7.0 آیفون و آیپد از اپ‌استور (Flyfrog LLC)"],
  ["PattN ویندوز", "github:patterniha/PattN:PattN-windows-64-desktop.zip", "آخرین نسخه رسمی 8.0.7-P57؛ ویندوز ۶۴ بیتی، فایل زیپ را استخراج و اجرا کنید"],
  ["Hiddify ویندوز", "github:hiddify/hiddify-app:Hiddify-Windows-Setup-x64.exe", "آخرین نسخه رسمی 6.4.0؛ ویندوز ۶۴ بیتی"],
];

async function showApps(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const { results } = await env.DB.prepare(
    "SELECT * FROM apps WHERE active = 1 ORDER BY sort, id"
  ).all();
  if (!results.length) {
    await send(env, chatId, "فعلاً نرم‌افزاری ثبت نشده.", mainMenu(env));
    return;
  }
  const rows = results.map((a) => [{ text: `📱 ${a.title}`, callback_data: `app:${a.id}` }]);
  rows.push([{ text: "⬅️ بازگشت", callback_data: "menu" }]);
  await send(env, chatId, "نرم‌افزار موردنظرت رو انتخاب کن:", keyboard(rows));
}

async function showApp(env, chatId, appId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const app = await env.DB.prepare("SELECT * FROM apps WHERE id = ? AND active = 1")
    .bind(appId)
    .first();
  if (!app) {
    await send(env, chatId, "این نرم‌افزار پیدا نشد.", mainMenu(env));
    return;
  }
  const caption = [`<b>${esc(app.title)}</b>`, app.description ? esc(app.description) : null]
    .filter(Boolean)
    .join("\n\n");
  if (app.file_id) {
    await tg(env, "sendDocument", {
      chat_id: chatId,
      document: app.file_id,
      caption,
      parse_mode: "HTML",
      reply_markup: keyboard([[{ text: "⬅️ بازگشت به نرم‌افزارها", callback_data: "apps" }]]),
    });
    if (messageId) await tg(env, "deleteMessage", { chat_id: chatId, message_id: messageId });
    return;
  }
  await send(
    env,
    chatId,
    caption,
    keyboard([
      [{ text: "⬇️ دانلود نرم‌افزار", url: await resolveAppUrl(app.url) }],
      [{ text: "⬅️ بازگشت به نرم‌افزارها", callback_data: "apps" }],
    ])
  );
}

async function showSupport(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const username = String(env.SUPPORT_USERNAME || "").replace(/^@/, "");
  const support = username ? `@${username}` : "";
  await send(
    env,
    chatId,
    support
      ? `برای پشتیبانی به ${esc(support)} پیام بده. شماره سفارشت رو هم بنویس تا سریع‌تر رسیدگی بشه.`
      : "پشتیبانی هنوز تنظیم نشده.",
    support
      ? keyboard([
          [{ text: "💬 پیام به پشتیبانی", url: `https://t.me/${username}` }],
          [{ text: "⬅️ بازگشت", callback_data: "menu" }],
        ])
      : mainMenu(env)
  );
}

// ---- Admin ----

async function adminHelp(env, chatId) {
  await send(
    env,
    chatId,
    [
      "<b>پنل ادمین</b>",
      "",
      "افزودن پلن:",
      "<code>/addplan عنوان|قیمت تومان|روز|گیگ</code>",
      "مثال: <code>/addplan یک‌ماهه ۵۰ گیگ|150000|30|50</code>",
      "",
      "افزودن کانفیگ به موجودی یک پلن:",
      "<code>/addconfig شناسه_پلن</code> بعد کانفیگ‌ها رو هرکدوم در یک خط بفرست.",
      "",
      "رساندن موجودی همه پلن‌ها به یک عدد با تکرار آخرین کانفیگ هر پلن:",
      "<code>/fillstock 1000</code>",
      "",
      "افزودن نرم‌افزار با لینک دانلود:",
      "<code>/addapp عنوان|لینک دانلود|توضیحات</code>",
      "افزودن نرم‌افزار با فایل:",
      "<code>/addappfile عنوان|توضیحات</code> بعد فایل رو بفرست.",
      "<code>/applist</code> لیست نرم‌افزارها",
      "<code>/delapp شناسه</code> حذف نرم‌افزار",
      "<code>/toggleapp شناسه</code> فعال/غیرفعال کردن نرم‌افزار",
      "",
      "تنظیم کارت پرداخت:",
      "<code>/setcard شماره_کارت|نام صاحب کارت</code>",
      "",
      "<code>/stock</code> موجودی و پلن‌ها",
      "<code>/pending</code> سفارش‌های منتظر تأیید",
      "<code>/toggleplan شناسه</code> فعال/غیرفعال کردن پلن",
      "<code>/stats</code> آمار فروش",
    ].join("\n"),
    keyboard([
      [
        { text: "📊 آمار", callback_data: "admin:stats" },
        { text: "🧾 منتظر تأیید", callback_data: "admin:pending" },
      ],
      [{ text: "📦 موجودی", callback_data: "admin:stock" }],
    ])
  );
}

async function showStock(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const { results } = await env.DB.prepare(
    `SELECT p.*,
        SUM(CASE WHEN c.status = 'available' THEN 1 ELSE 0 END) AS available,
        SUM(CASE WHEN c.status = 'reserved' THEN 1 ELSE 0 END) AS reserved,
        SUM(CASE WHEN c.status = 'sold' THEN 1 ELSE 0 END) AS sold
       FROM plans p LEFT JOIN configs c ON c.plan_id = p.id
      GROUP BY p.id ORDER BY p.id`
  ).all();
  if (!results.length) {
    await send(env, chatId, "هنوز پلنی ساخته نشده. با /addplan بساز.");
    return;
  }
  const lines = results.map(
    (p) =>
      `#${p.id} ${esc(p.title)} — ${priceFa(p.price_toman)} — ${p.active ? "فعال" : "غیرفعال"}\nموجود: ${p.available || 0} | رزرو: ${p.reserved || 0} | فروخته: ${p.sold || 0}`
  );
  await send(env, chatId, lines.join("\n\n"));
}

async function showPending(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT o.*, p.title AS plan_title FROM orders o JOIN plans p ON p.id = o.plan_id
      WHERE o.status IN ('receipt_sent', 'approved_no_stock') ORDER BY o.id LIMIT 20`
  ).all();
  if (!results.length) {
    await send(env, chatId, "سفارش منتظر تأییدی نیست. ✅");
    return;
  }
  for (const o of results) {
    await send(
      env,
      chatId,
      `#${o.id} — ${esc(o.plan_title)} — ${priceFa(o.amount)}\nخریدار: ${o.user_id}\nوضعیت: ${STATUS_FA[o.status]}`,
      keyboard([
        [
          { text: "✅ تأیید و تحویل", callback_data: `admin:approve:${o.id}` },
          { text: "❌ رد", callback_data: `admin:reject:${o.id}` },
        ],
      ])
    );
  }
}

async function showStats(env, chatId, messageId) {
  const send = (e, c, ...rest) => sendOrEdit(e, c, messageId, ...rest);
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM users) AS users,
       (SELECT COUNT(*) FROM orders WHERE status = 'delivered') AS delivered,
       (SELECT COALESCE(SUM(amount), 0) FROM orders WHERE status = 'delivered') AS revenue,
       (SELECT COUNT(*) FROM configs WHERE status = 'available') AS stock`
  ).first();
  await send(
    env,
    chatId,
    [
      `کاربران: ${Number(row.users).toLocaleString("fa-IR")}`,
      `سفارش تحویل‌شده: ${Number(row.delivered).toLocaleString("fa-IR")}`,
      `درآمد: ${priceFa(row.revenue)}`,
      `کانفیگ موجود: ${Number(row.stock).toLocaleString("fa-IR")}`,
    ].join("\n")
  );
}

async function addConfigs(env, chatId, planId, text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) {
    await send(env, chatId, "کانفیگی پیدا نشد. هر کانفیگ رو در یک خط بفرست.");
    return;
  }
  const statements = lines.map((content) =>
    env.DB.prepare("INSERT INTO configs (plan_id, content) VALUES (?, ?)").bind(planId, content)
  );
  await env.DB.batch(statements);
  await send(env, chatId, `${lines.length.toLocaleString("fa-IR")} کانفیگ به موجودی پلن #${planId} اضافه شد. ✅`);

  // Fulfill paid orders that were waiting for stock.
  const { results } = await env.DB.prepare(
    "SELECT * FROM orders WHERE plan_id = ? AND status = 'approved_no_stock' ORDER BY id"
  )
    .bind(planId)
    .all();
  for (const order of results) {
    const delivered = await deliverOrder(env, order);
    if (!delivered) break;
    await send(env, chatId, `سفارش منتظر #${order.id} هم خودکار تحویل داده شد. ✅`);
  }
}

async function fillStock(env, chatId, target) {
  const { results: plans } = await env.DB.prepare(
    `SELECT p.id, p.title,
        (SELECT c.content FROM configs c WHERE c.plan_id = p.id ORDER BY c.id DESC LIMIT 1) AS content,
        SUM(CASE WHEN c.status = 'available' THEN 1 ELSE 0 END) AS available
       FROM plans p LEFT JOIN configs c ON c.plan_id = p.id
      WHERE p.active = 1
      GROUP BY p.id ORDER BY p.id`
  ).all();

  if (!plans.length) {
    await send(env, chatId, "پلن فعالی پیدا نشد.");
    return;
  }

  const lines = [];
  for (const plan of plans) {
    const available = Number(plan.available || 0);
    if (!plan.content) {
      lines.push(`#${plan.id} ${esc(plan.title)}: کانفیگی ندارد و رد شد.`);
      continue;
    }
    const missing = Math.max(0, target - available);
    if (missing > 0) {
      await env.DB.prepare(
        `WITH RECURSIVE seq(n) AS (
           SELECT 1
           UNION ALL
           SELECT n + 1 FROM seq WHERE n < ?
         )
         INSERT INTO configs (plan_id, content)
         SELECT ?, ? FROM seq`
      )
        .bind(missing, plan.id, plan.content)
        .run();
    }
    lines.push(
      `#${plan.id} ${esc(plan.title)}: موجودی از ${available.toLocaleString("fa-IR")} به ${Math.max(available, target).toLocaleString("fa-IR")} رسید.`
    );

    // Fulfill paid orders that were waiting for stock.
    const { results: waiting } = await env.DB.prepare(
      "SELECT * FROM orders WHERE plan_id = ? AND status = 'approved_no_stock' ORDER BY id"
    )
      .bind(plan.id)
      .all();
    for (const order of waiting) {
      const delivered = await deliverOrder(env, order);
      if (!delivered) break;
    }
  }

  await send(env, chatId, ["موجودی پلن‌ها به‌روز شد. ✅", "", ...lines].join("\n"));
}

async function releaseExpiredReservations(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, user_id FROM orders
      WHERE status = 'pending_payment' AND created_at < datetime('now', '-2 hours')`
  ).all();
  for (const order of results) {
    await releaseOrderConfig(env, order.id);
    await env.DB.prepare(
      "UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?"
    )
      .bind(order.id)
      .run();
    await send(env, order.user_id, `سفارش #${order.id} به دلیل عدم پرداخت لغو شد و رزرو کانفیگ آزاد شد.`);
  }
}

// ---- Update routing ----

async function handleUpdate(env, update) {
  if (update.callback_query) return handleCallback(env, update.callback_query);
  if (update.message) return handleMessage(env, update.message);
}

async function handleCallback(env, query) {
  const userId = query.from.id;
  const chatId = query.message?.chat?.id || userId;
  const messageId = query.message?.message_id;
  const data = query.data || "";
  await upsertUser(env, query.from);

  const answer = (text) =>
    tg(env, "answerCallbackQuery", { callback_query_id: query.id, text: text || undefined });

  if (data === "menu") {
    await answer();
    return showMainMenu(env, chatId, messageId);
  }
  if (data === "plans") {
    await answer();
    return showPlans(env, chatId, messageId);
  }
  if (data.startsWith("plan:")) {
    await answer();
    return showPlan(env, chatId, Number(data.slice(5)), messageId);
  }
  if (data.startsWith("buy:")) {
    await answer("در حال ثبت سفارش…");
    return createOrder(env, chatId, userId, Number(data.slice(4)), query.from);
  }
  if (data.startsWith("cancel_order:")) {
    const orderId = Number(data.slice("cancel_order:".length));
    const order = await env.DB.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?")
      .bind(orderId, userId)
      .first();
    if (order && order.status === "pending_payment") {
      await releaseOrderConfig(env, orderId);
      await env.DB.prepare(
        "UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?"
      )
        .bind(orderId)
        .run();
      await clearState(env, userId);
      await answer("سفارش لغو شد.");
      await send(env, chatId, `سفارش #${orderId} لغو شد.`, mainMenu(env));
    } else {
      await answer("این سفارش قابل لغو نیست.");
    }
    return;
  }
  if (data === "myorders") {
    await answer();
    return showMyOrders(env, chatId, userId, messageId);
  }
  if (data === "support") {
    await answer();
    return showSupport(env, chatId, messageId);
  }
  if (data === "apps") {
    await answer();
    return showApps(env, chatId, messageId);
  }
  if (data.startsWith("app:")) {
    await answer();
    return showApp(env, chatId, Number(data.slice(4)), messageId);
  }
  if (data.startsWith("resend:")) {
    const orderId = Number(data.slice(7));
    const row = await env.DB.prepare(
      `SELECT o.id, c.id AS config_id, c.content FROM orders o JOIN configs c ON c.id = o.config_id
        WHERE o.id = ? AND o.user_id = ? AND o.status = 'delivered'`
    )
      .bind(orderId, userId)
      .first();
    await answer(row ? "کانفیگ ارسال شد." : "کانفیگی پیدا نشد.");
    if (row)
      await send(
        env,
        chatId,
        `<code>${esc(await deliveryLink(env, row.id, { id: row.config_id, content: row.content }))}</code>`
      );
    return;
  }

  if (data.startsWith("admin:")) {
    if (!isAdmin(env, userId)) {
      await answer("دسترسی نداری.");
      return;
    }
    const [, action, arg] = data.split(":");
    if (action === "approve") {
      const result = await approveOrder(env, chatId, Number(arg));
      await answer(result.slice(0, 190));
      await send(env, chatId, esc(result));
      return;
    }
    if (action === "reject") {
      const result = await rejectOrder(env, Number(arg));
      await answer(result.slice(0, 190));
      await send(env, chatId, esc(result));
      return;
    }
    await answer();
    if (action === "stock") return showStock(env, chatId, messageId);
    if (action === "pending") return showPending(env, chatId);
    if (action === "stats") return showStats(env, chatId, messageId);
  }

  await answer();
}

async function handleMessage(env, message) {
  const userId = message.from?.id;
  const chatId = message.chat.id;
  if (!userId) return;
  await upsertUser(env, message.from);

  const text = (message.text || "").trim();
  const command = text.startsWith("/") ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";
  const argText = command ? text.slice(text.indexOf(command) + command.length).trim() : text;

  if (command === "/cancel") {
    await clearState(env, userId);
    await send(env, chatId, "لغو شد.", mainMenu(env));
    return;
  }

  // Stateful flows (receipt upload, bulk config import).
  const state = await getState(env, userId);
  if (state && !command) {
    if (state.state === "awaiting_receipt" && (message.photo || text)) {
      return submitReceipt(env, message, Number(state.data));
    }
    if (state.state === "admin_add_app_file" && isAdmin(env, userId) && message.document) {
      await clearState(env, userId);
      const [title, description] = String(state.data).split("|").map((s) => s.trim());
      const inserted = await env.DB.prepare(
        "INSERT INTO apps (title, description, file_id) VALUES (?, ?, ?)"
      )
        .bind(title, description || null, message.document.file_id)
        .run();
      await send(
        env,
        chatId,
        `نرم‌افزار «${esc(title)}» با شناسه ${inserted.meta.last_row_id} اضافه شد. ✅`
      );
      return;
    }
    if (state.state === "admin_add_config" && isAdmin(env, userId) && text) {
      await clearState(env, userId);
      return addConfigs(env, chatId, Number(state.data), text);
    }
  }

  switch (command) {
    case "/start":
    case "/menu":
      return showMainMenu(env, chatId);
    case "/buy":
    case "/plans":
      return showPlans(env, chatId);
    case "/myorders":
      return showMyOrders(env, chatId, userId);
    case "/support":
      return showSupport(env, chatId);
    case "/apps":
      return showApps(env, chatId);
    case "/myid":
      await send(env, chatId, `شناسه عددی تو: <code>${userId}</code>`);
      return;
  }

  if (command.startsWith("/") && isAdmin(env, userId)) {
    if (command === "/admin") return adminHelp(env, chatId);
    if (command === "/stock") return showStock(env, chatId);
    if (command === "/pending") return showPending(env, chatId);
    if (command === "/stats") return showStats(env, chatId);

    if (command === "/addplan") {
      const [title, price, days, gb] = argText.split("|").map((s) => s.trim());
      const priceNum = Number(normalizeDigits(price || "").replace(/[^\d]/g, ""));
      if (!title || !priceNum) {
        await send(env, chatId, "قالب درست:\n<code>/addplan عنوان|قیمت تومان|روز|گیگ</code>");
        return;
      }
      const inserted = await env.DB.prepare(
        "INSERT INTO plans (title, price_toman, duration_days, data_gb) VALUES (?, ?, ?, ?)"
      )
        .bind(
          title,
          priceNum,
          Number(normalizeDigits(days || "").replace(/[^\d]/g, "")) || null,
          Number(normalizeDigits(gb || "").replace(/[^\d.]/g, "")) || null
        )
        .run();
      await send(
        env,
        chatId,
        `پلن «${esc(title)}» با شناسه ${inserted.meta.last_row_id} ساخته شد. ✅\nحالا با <code>/addconfig ${inserted.meta.last_row_id}</code> کانفیگ بهش اضافه کن.`
      );
      return;
    }

    if (command === "/addconfig") {
      const planId = Number(normalizeDigits(argText).replace(/[^\d]/g, ""));
      const plan = planId
        ? await env.DB.prepare("SELECT * FROM plans WHERE id = ?").bind(planId).first()
        : null;
      if (!plan) {
        await send(env, chatId, "پلن پیدا نشد. اول با /stock شناسه پلن‌ها رو ببین.");
        return;
      }
      await setState(env, userId, "admin_add_config", planId);
      await send(
        env,
        chatId,
        `کانفیگ‌های پلن «${esc(plan.title)}» رو بفرست؛ هر کانفیگ در یک خط.\nبرای لغو: /cancel`
      );
      return;
    }

    if (command === "/fillstock") {
      const target = Number(normalizeDigits(argText).replace(/[^\d]/g, ""));
      if (!target || target > 10000) {
        await send(env, chatId, "قالب درست:\n<code>/fillstock 1000</code>");
        return;
      }
      await fillStock(env, chatId, target);
      return;
    }

    if (command === "/toggleplan") {
      const planId = Number(normalizeDigits(argText).replace(/[^\d]/g, ""));
      const result = await env.DB.prepare(
        "UPDATE plans SET active = 1 - active WHERE id = ?"
      )
        .bind(planId)
        .run();
      await send(env, chatId, result.meta.changes ? "وضعیت پلن عوض شد. با /stock بررسی کن." : "پلن پیدا نشد.");
      return;
    }

    if (command === "/syncapps") {
      await env.DB.prepare("DELETE FROM apps").run();
      const statements = DEFAULT_APPS.map(([title, url, description], i) =>
        env.DB.prepare(
          "INSERT INTO apps (title, url, description, sort) VALUES (?, ?, ?, ?)"
        ).bind(title, url, description, i)
      );
      await env.DB.batch(statements);
      await send(
        env,
        chatId,
        "لیست نرم‌افزارها به‌روز شد ✅\n🦅 Skynet Eagle در ابتدای لیست قرار گرفت؛ نسخه‌های اندروید یونیورسال (قابل نصب روی همه دستگاه‌ها) + PattNG اندروید و PattN ویندوز هم هستند.\nبا /applist بررسی کن."
      );
      return;
    }
    if (command === "/addapp") {
      const [title, url, ...descParts] = argText.split("|").map((s) => s.trim());
      if (!title || !/^https?:\/\//i.test(url || "")) {
        await send(
          env,
          chatId,
          "قالب درست:\n<code>/addapp عنوان|لینک دانلود|توضیحات</code>"
        );
        return;
      }
      const inserted = await env.DB.prepare(
        "INSERT INTO apps (title, description, url) VALUES (?, ?, ?)"
      )
        .bind(title, descParts.join("|") || null, url)
        .run();
      await send(
        env,
        chatId,
        `نرم‌افزار «${esc(title)}» با شناسه ${inserted.meta.last_row_id} اضافه شد. ✅`
      );
      return;
    }

    if (command === "/addappfile") {
      const [title, ...descParts] = argText.split("|").map((s) => s.trim());
      if (!title) {
        await send(
          env,
          chatId,
          "قالب درست:\n<code>/addappfile عنوان|توضیحات</code>\nبعد فایل نرم‌افزار رو بفرست."
        );
        return;
      }
      await setState(env, userId, "admin_add_app_file", [title, descParts.join("|")].join("|"));
      await send(env, chatId, `فایل نرم‌افزار «${esc(title)}» رو بفرست.\nبرای لغو: /cancel`);
      return;
    }

    if (command === "/applist") {
      const { results } = await env.DB.prepare("SELECT * FROM apps ORDER BY sort, id").all();
      if (!results.length) {
        await send(env, chatId, "هنوز نرم‌افزاری ثبت نشده.");
        return;
      }
      const lines = results.map(
        (a) =>
          `#${a.id} ${esc(a.title)} — ${a.active ? "فعال" : "غیرفعال"} — ${a.file_id ? "فایل" : "لینک"}`
      );
      await send(env, chatId, lines.join("\n"));
      return;
    }

    if (command === "/delapp") {
      const appId = Number(normalizeDigits(argText).replace(/[^\d]/g, ""));
      const result = await env.DB.prepare("DELETE FROM apps WHERE id = ?").bind(appId).run();
      await send(env, chatId, result.meta.changes ? "نرم‌افزار حذف شد. ✅" : "نرم‌افزار پیدا نشد.");
      return;
    }

    if (command === "/toggleapp") {
      const appId = Number(normalizeDigits(argText).replace(/[^\d]/g, ""));
      const result = await env.DB.prepare("UPDATE apps SET active = 1 - active WHERE id = ?")
        .bind(appId)
        .run();
      await send(
        env,
        chatId,
        result.meta.changes ? "وضعیت نرم‌افزار عوض شد. با /applist بررسی کن." : "نرم‌افزار پیدا نشد."
      );
      return;
    }

    if (command === "/setcard") {
      const [card, name] = argText.split("|").map((s) => s.trim());
      if (!card) {
        await send(env, chatId, "قالب درست:\n<code>/setcard شماره_کارت|نام صاحب کارت</code>");
        return;
      }
      await setSetting(env, "payment_card", normalizeDigits(card).replace(/[^\d]/g, ""));
      if (name) await setSetting(env, "payment_name", name);
      await send(env, chatId, "اطلاعات کارت پرداخت ذخیره شد. ✅");
      return;
    }
  }

  if (message.photo) {
    await send(env, chatId, "برای ارسال رسید، اول از منوی خرید یک پلن انتخاب کن تا سفارش ثبت بشه.", mainMenu(env));
    return;
  }

  await showMainMenu(env, chatId);
}
