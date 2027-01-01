const TELEGRAM_API = "https://api.telegram.org";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "IMUCET Question Manager", mode: "telegram-webhook" });
    }

    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return json({ ok: false, error: "Not found" }, 404);
    }

    // Verify Telegram's webhook secret before processing any update.
    const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!env.WEBHOOK_SECRET || suppliedSecret !== env.WEBHOOK_SECRET) {
      return json({ ok: false, error: "Unauthorized" }, 401);
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    try {
      await handleUpdate(update, env);
      return json({ ok: true });
    } catch (error) {
      // Avoid logging tokens, secrets, or full message content.
      console.error("Update processing failed:", safeError(error));
      // Return 200 to avoid Telegram retry storms for application-level errors.
      return json({ ok: true, warning: "Update received; processing failed. Check Worker logs." });
    }
  },
};

async function handleUpdate(update, env) {
  const message = update?.message;
  if (!message || !message.chat) return;

  const chatId = message.chat.id;
  const fromId = message.from?.id;
  const chatType = message.chat.type;

  // /myid is available in a private chat so the owner can verify their ID.
  const text = (message.text || message.caption || "").trim();
  if (chatType === "private" && /^\/myid(?:@\w+)?(?:\s|$)/i.test(text)) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `Your Telegram ID is: ${fromId}`,
    });
    return;
  }

  // The question manager accepts submissions and admin commands only from
  // the configured owner, in the bot's private chat.
  if (chatType !== "private" || String(fromId) !== String(env.OWNER_TELEGRAM_ID || "")) {
    return;
  }

  if (!text) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Please send a text question. This version currently supports text only (not photos or PDFs).",
    });
    return;
  }

  const command = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (command) {
    const name = command[1].toLowerCase();
    const arg = (command[2] || "").trim();

    if (name === "start") {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Hello! IMUCET Question Manager is running on Cloudflare. Send me a text question to add it to the pending inbox.\n\nCommands: /help, /myid, /pending, /approve ID, /reject ID, /publish ID",
      });
      return;
    }
    if (name === "help") {
      await telegram(env, "sendMessage", {
        chat_id: chatId,
        text: "Send a text question to save it as pending.\n\n/pending — list pending questions\n/approve ID — approve a question\n/reject ID — reject a question\n/publish ID — publish an approved question to your destination group\n/myid — show your Telegram numeric ID",
      });
      return;
    }
    if (name === "pending") {
      await showPending(env, chatId);
      return;
    }
    if (["approve", "reject", "publish"].includes(name)) {
      const id = parseId(arg);
      if (!id) {
        await telegram(env, "sendMessage", {
          chat_id: chatId,
          text: `Usage: /${name} ID`,
        });
        return;
      }
      if (name === "approve") await setStatus(env, chatId, id, "pending", "approved");
      if (name === "reject") await setStatus(env, chatId, id, "pending", "rejected");
      if (name === "publish") await publishQuestion(env, chatId, id);
      return;
    }
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "Unknown command. Send /help to see available commands.",
    });
    return;
  }

  await saveQuestion(env, chatId, fromId, text);
}

async function saveQuestion(env, chatId, fromId, question) {
  const normalized = question.replace(/\s+/g, " ").trim().toLowerCase();
  const contentHash = await sha256(normalized);
  const category = categorize(question);

  const response = await supabase(env, "questions", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: {
      question,
      category,
      status: "pending",
      content_hash: contentHash,
      submitted_by: Number(fromId),
    },
  });

  if (response.ok) {
    const rows = await response.json();
    const id = rows?.[0]?.id;
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `Question saved successfully.\nID: ${id}\nCategory: ${category}\nStatus: pending`,
    });
    return;
  }

  if (response.status === 409) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: "This question appears to be a duplicate. It was not added again.",
    });
    return;
  }

  throw new Error(`Supabase insert failed (${response.status})`);
}

async function showPending(env, chatId) {
  const response = await supabase(env, "questions?select=id,question,category,created_at&status=eq.pending&order=created_at.asc&limit=20");
  if (!response.ok) throw new Error(`Supabase pending query failed (${response.status})`);
  const rows = await response.json();

  if (!rows.length) {
    await telegram(env, "sendMessage", { chat_id: chatId, text: "There are no pending questions." });
    return;
  }

  const lines = rows.map((row) => {
    const short = row.question.length > 220 ? row.question.slice(0, 217) + "..." : row.question;
    return `ID: ${row.id}\nCategory: ${row.category}\n${short}`;
  });
  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: `Pending questions (showing up to 20):\n\n${lines.join("\n\n---\n\n")}`,
  });
}

async function setStatus(env, chatId, id, expected, next) {
  const response = await supabase(env, `questions?id=eq.${id}&status=eq.${expected}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: { status: next },
  });
  if (!response.ok) throw new Error(`Supabase status update failed (${response.status})`);
  const rows = await response.json();

  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: rows.length
      ? `Question ${id} marked as ${next}.`
      : `Question ${id} was not changed. Check that it exists and is currently ${expected}.`,
  });
}

async function publishQuestion(env, chatId, id) {
  const read = await supabase(env, `questions?select=id,question,category,status&id=eq.${id}&limit=1`);
  if (!read.ok) throw new Error(`Supabase question lookup failed (${read.status})`);
  const rows = await read.json();
  const row = rows[0];

  if (!row) {
    await telegram(env, "sendMessage", { chat_id: chatId, text: `Question ${id} was not found.` });
    return;
  }
  if (row.status !== "approved") {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: `Question ${id} is currently "${row.status}". Only approved questions can be published.`,
    });
    return;
  }

  const groupId = env.DESTINATION_GROUP_ID;
  if (!groupId) throw new Error("DESTINATION_GROUP_ID is not configured");

  const publishedText = `IMUCET Question #${row.id}\nCategory: ${row.category}\n\n${row.question}`;
  await telegram(env, "sendMessage", { chat_id: groupId, text: publishedText });

  const update = await supabase(env, `questions?id=eq.${id}&status=eq.approved`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: { status: "published", published_at: new Date().toISOString() },
  });
  if (!update.ok) throw new Error(`Question sent, but Supabase publish update failed (${update.status})`);

  await telegram(env, "sendMessage", {
    chat_id: chatId,
    text: `Question ${id} published to your destination group.`,
  });
}

function categorize(question) {
  const q = question.toLowerCase();
  const groups = [
    ["Marine Engineering", ["marine", "ship", "engine", "diesel", "turbocharger", "boiler", "pump", "machinery", "lubrication"]],
    ["IMUCET Mathematics", ["mathematics", "maths", "algebra", "trigonometry", "calculus", "probability"]],
    ["IMUCET Physics", ["physics", "force", "motion", "current", "voltage", "optics", "thermodynamics"]],
    ["IMUCET Chemistry", ["chemistry", "chemical", "molecule", "atom", "reaction", "acid", "base"]],
    ["English", ["english", "grammar", "synonym", "antonym", "comprehension"]],
    ["General Knowledge", ["general knowledge", "gk", "current affairs", "history", "geography"]],
  ];
  for (const [category, keywords] of groups) {
    if (keywords.some((word) => q.includes(word))) return category;
  }
  return "Uncategorised";
}

function parseId(value) {
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function supabase(env, path, options = {}) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new Error("Supabase environment variables are missing");
  }
  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const url = path.startsWith("http") ? path : `${base}/rest/v1/${path}`;
  const headers = new Headers(options.headers || {});
  headers.set("apikey", env.SUPABASE_SECRET_KEY);
  headers.set("Authorization", `Bearer ${env.SUPABASE_SECRET_KEY}`);
  headers.set("Content-Type", "application/json");
  return fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
}

async function telegram(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot token is missing");
  const response = await fetch(`${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(`Telegram ${method} failed (${response.status})`);
  }
  return data;
}

function safeError(error) {
  return String(error?.message || error).slice(0, 300);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
