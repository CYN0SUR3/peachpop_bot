// =====================================================================
// АНОНІМНИЙ БОТ
// Люди пишуть боту, а повідомлення приходять тільки власниці (OWNER_ID)
// без імені та username відправника. Власниця відповідає через Reply
// і може заблокувати того, хто набридає. Зміни в повідомленнях (і людини,
// і власниці) автоматично дублюються в чаті співрозмовника.
// Таблиці в Supabase: anon_msgs, anon_blocked, anon_replies.
// =====================================================================

const TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME || "";
const OWNER_ID = String(process.env.OWNER_ID || "").trim();
const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;
const SECRET = process.env.WEBHOOK_SECRET;
// Скільки повідомлень на хвилину можна надсилати одній людині (захист від спаму)
const LIMIT_PER_MIN = parseInt(process.env.LIMIT_PER_MIN || "5", 10);
const API = `https://api.telegram.org/bot${TOKEN}`;

// Підпис над відповідями власниці
const REPLY_HEAD = "💬 Відповідь:";

// ---------- Telegram ----------
async function tg(method, body) {
  const r = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function tgForm(method, form) {
  const r = await fetch(`${API}/${method}`, { method: "POST", body: form });
  return r.json();
}

const send = (chatId, text) => tg("sendMessage", { chat_id: chatId, text });

// Тиха підтвердження-реакція замість окремого повідомлення. Якщо не вийшло, пишемо текстом
async function ack(chatId, messageId, fallbackText) {
  const r = await tg("setMessageReaction", {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: "emoji", emoji: "👍" }],
  });
  if (!r.ok && fallbackText) return send(chatId, fallbackText);
}

async function downloadFile(fileId) {
  const info = await tg("getFile", { file_id: fileId });
  if (!info.ok) throw new Error("Не вдалося отримати файл");
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${info.result.file_path}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---------- Supabase ----------
const sbHeaders = {
  apikey: SB_KEY,
  "Content-Type": "application/json",
  // Старий ключ (eyJ...) це JWT і потребує Bearer. Новий (sb_secret_...) ні.
  ...(SB_KEY && SB_KEY.startsWith("eyJ") ? { Authorization: `Bearer ${SB_KEY}` } : {}),
};

async function sb(path, opts = {}) {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders, ...opts });
    if (!r.ok) {
      console.error("Supabase error:", path.split("?")[0], r.status, await r.text());
      return null;
    }
    const t = await r.text();
    return t ? JSON.parse(t) : [];
  } catch (e) {
    console.error("Supabase exception:", e.message);
    return null;
  }
}

async function isBlocked(userId) {
  const rows = await sb(`anon_blocked?user_id=eq.${userId}&select=user_id`);
  return Array.isArray(rows) && rows.length > 0;
}

async function recentCount(userId) {
  const since = new Date(Date.now() - 60 * 1000).toISOString();
  const rows = await sb(
    `anon_msgs?sender_id=eq.${userId}&created_at=gt.${encodeURIComponent(since)}` +
      `&select=owner_msg_id&limit=${LIMIT_PER_MIN + 1}`
  );
  return Array.isArray(rows) ? rows.length : 0;
}

// Зв'язок «копія в чаті власниці → відправник». Якщо нових колонок ще немає в базі,
// зберігаємо хоча б основне, щоб відповіді й блокування працювали
async function saveMapping(ownerMsgId, senderId, senderMsgId, muid) {
  const post = (body) =>
    sb("anon_msgs", {
      method: "POST",
      headers: { ...sbHeaders, Prefer: "return=minimal" },
      body: JSON.stringify(body),
    });
  const full = await post({
    owner_msg_id: ownerMsgId,
    sender_id: senderId,
    sender_msg_id: senderMsgId,
    muid: muid || null,
  });
  if (full === null) await post({ owner_msg_id: ownerMsgId, sender_id: senderId });
}

async function findSender(ownerMsgId) {
  const rows = await sb(`anon_msgs?owner_msg_id=eq.${ownerMsgId}&select=sender_id`);
  return rows && rows[0] ? rows[0].sender_id : null;
}

// За повідомленням відправника знаходимо його копію в чаті власниці
async function findOwnerCopy(senderId, senderMsgId) {
  const rows = await sb(
    `anon_msgs?sender_id=eq.${senderId}&sender_msg_id=eq.${senderMsgId}&select=owner_msg_id,muid`
  );
  return rows && rows[0] ? rows[0] : null;
}

const saveReply = (ownerMsgId, senderId, deliveredId, muid) =>
  sb("anon_replies", {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      owner_msg_id: ownerMsgId,
      sender_id: senderId,
      delivered_msg_id: deliveredId,
      muid: muid || null,
    }),
  });

async function findReply(ownerMsgId) {
  const rows = await sb(
    `anon_replies?owner_msg_id=eq.${ownerMsgId}&select=sender_id,delivered_msg_id,muid`
  );
  return rows && rows[0] ? rows[0] : null;
}

const blockUser = (userId) =>
  sb("anon_blocked?on_conflict=user_id", {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ user_id: userId }),
  });

const unblockUser = (userId) =>
  sb(`anon_blocked?user_id=eq.${userId}`, { method: "DELETE" });

// ---------- Допоміжне ----------
// Медіа, яке можна замінити під час редагування (голосові й кружечки Telegram редагувати не дозволяє)
function mediaOf(msg) {
  if (msg.photo) {
    const p = msg.photo[msg.photo.length - 1];
    return { type: "photo", id: p.file_id, uid: p.file_unique_id };
  }
  for (const type of ["video", "animation", "document", "audio"]) {
    if (msg[type]) return { type, id: msg[type].file_id, uid: msg[type].file_unique_id };
  }
  return null;
}

const headWrap = (head, body) => (body ? `${head}\n\n${body}` : head);
const shiftEnts = (ents, by) => (ents || []).map((e) => ({ ...e, offset: e.offset + by }));
const notBlocked = (d) => !/blocked|deactivated|chat not found|user is deactivated/i.test(d || "");

// Антиспам для службових повідомлень власниці
let lastAlertAt = 0;
let lastVoiceNoticeAt = 0;

async function alertOwner(text) {
  if (Date.now() - lastAlertAt < 60 * 1000) return;
  lastAlertAt = Date.now();
  return send(OWNER_ID, text);
}

async function voiceNotice() {
  if (Date.now() - lastVoiceNoticeAt < 6 * 3600 * 1000) return;
  lastVoiceNoticeAt = Date.now();
  return send(
    OWNER_ID,
    "ℹ️ Через налаштування приватності Telegram не дозволяє ботам надсилати тобі голосові й кружечки. " +
      "Тому я надсилаю їх як файл (голосове) чи звичайне відео (кружечок).\n\n" +
      "Щоб отримувати їх як звичайні: Налаштування → Конфіденційність → Голосові повідомлення → дозволь усім (це функція Telegram Premium)."
  );
}

// Голосове чи кружечок, які Telegram не дозволив доставити як є: надсилаємо файлом
async function deliverAsFile(target, msg, head) {
  try {
    const isVoice = !!msg.voice;
    const buf = await downloadFile(isVoice ? msg.voice.file_id : msg.video_note.file_id);
    const form = new FormData();
    form.append("chat_id", String(target));
    form.append(
      "caption",
      (head ? head + "\n" : "") + (isVoice ? "🎙 Голосове (надіслано файлом)" : "⭕ Кружечок (надіслано відео)")
    );
    if (isVoice) {
      form.append("document", new Blob([buf], { type: "audio/ogg" }), "voice.ogg");
      return await tgForm("sendDocument", form);
    }
    form.append("video", new Blob([buf], { type: "video/mp4" }), "circle.mp4");
    return await tgForm("sendVideo", form);
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

// Копія повідомлення людини в чат власниці
async function deliverToOwner(msg) {
  let res = await tg("copyMessage", {
    chat_id: OWNER_ID,
    from_chat_id: msg.chat.id,
    message_id: msg.message_id,
  });
  if (!res.ok && (msg.voice || msg.video_note) && notBlocked(res.description)) {
    const alt = await deliverAsFile(OWNER_ID, msg, "");
    if (alt.ok) {
      await voiceNotice();
      return alt;
    }
  }
  return res;
}

// Відповідь власниці людині. Повертає результат Telegram (з id доставленого повідомлення)
async function deliverReply(senderId, msg) {
  const chatId = msg.chat.id;
  let res;
  if (msg.text) {
    res = await tg("sendMessage", {
      chat_id: senderId,
      text: headWrap(REPLY_HEAD, msg.text),
      entities: shiftEnts(msg.entities, REPLY_HEAD.length + 2),
    });
  } else if (mediaOf(msg) || msg.voice) {
    // Підпис «Відповідь» вшиваємо в підпис самого медіа
    res = await tg("copyMessage", {
      chat_id: senderId,
      from_chat_id: chatId,
      message_id: msg.message_id,
      caption: headWrap(REPLY_HEAD, msg.caption),
      caption_entities: shiftEnts(msg.caption_entities, msg.caption ? REPLY_HEAD.length + 2 : 0),
    });
  } else {
    const head = await send(senderId, REPLY_HEAD);
    res = head.ok
      ? await tg("copyMessage", { chat_id: senderId, from_chat_id: chatId, message_id: msg.message_id })
      : head;
  }
  if (!res.ok && (msg.voice || msg.video_note) && notBlocked(res.description)) {
    const alt = await deliverAsFile(senderId, msg, REPLY_HEAD);
    if (alt.ok) res = alt;
  }
  return res;
}

// Дублює редагування в копії повідомлення. head це підпис для відповідей власниці
async function applyEdit(chatId, messageId, edited, head, oldMuid) {
  if (typeof edited.text === "string") {
    return {
      res: await tg("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: head ? headWrap(head, edited.text) : edited.text,
        entities: shiftEnts(edited.entities, head ? head.length + 2 : 0),
      }),
    };
  }
  const m = mediaOf(edited);
  if (!m) return null; // голосові й кружечки редагувати не можна

  const cap = edited.caption;
  const caption = head ? headWrap(head, cap) : cap || "";
  const capEnts = shiftEnts(edited.caption_entities, head && cap ? head.length + 2 : 0);

  // Якщо в редагуванні замінили саме фото чи відео, міняємо медіа
  if (oldMuid && m.uid !== oldMuid) {
    const res = await tg("editMessageMedia", {
      chat_id: chatId,
      message_id: messageId,
      media: { type: m.type, media: m.id, caption, caption_entities: capEnts },
    });
    return { res, muid: m.uid };
  }
  return {
    res: await tg("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      caption,
      caption_entities: capEnts,
    }),
  };
}

const isFailure = (out) =>
  out && !out.res.ok && !/not modified/i.test(out.res.description || "");

// ---------- Тексти ----------
const SENDER_WELCOME =
  "Привіт! 👋\n\n" +
  "Тут можна написати анонімне повідомлення. Просто надішли текст, фото, відео, голосове, кружечок чи наліпку, і воно дійде до власниці бота.\n\n" +
  "Вона не бачить ні твого імені, ні username, ні фото профілю. Якщо вона захоче відповісти, відповідь прийде сюди. " +
  "Якщо виправиш своє повідомлення, воно виправиться і в неї.\n\n" +
  "Будь ласка, пиши по-людськи: за образи та спам доступ закривається.";

const OWNER_HELP = () =>
  "Привіт! Це твій анонімний бот 💌\n\n" +
  "Люди пишуть боту, а повідомлення приходять сюди без імені відправника.\n\n" +
  "Як відповісти: свайпни по повідомленню (Reply) і напиши відповідь. Вона анонімно дійде тому, хто писав.\n" +
  "Відповідь можна відредагувати: зміни повідомлення, і воно зміниться в людини. Так само, якщо людина виправить своє повідомлення, воно виправиться тут.\n" +
  "Як заблокувати: Reply на повідомлення і /block. Зняти блок: Reply і /unblock.\n\n" +
  (BOT_USERNAME
    ? `Посилання, яке можна давати людям:\nhttps://t.me/${BOT_USERNAME}`
    : "Посилання на бота: t.me/username_твого_бота");

// ---------- Власниця ----------
async function handleOwner(msg, cmd) {
  const chatId = msg.chat.id;

  if (cmd === "/start" || cmd === "/help") return send(chatId, OWNER_HELP());

  const replied = msg.reply_to_message;

  if (cmd === "/block" || cmd === "/unblock") {
    if (!replied) {
      return send(chatId, `Зроби Reply на повідомлення людини і напиши ${cmd}.`);
    }
    const senderId = await findSender(replied.message_id);
    if (!senderId) {
      return send(chatId, "Не можу визначити відправника: повідомлення старе або не від анонімного користувача.");
    }
    if (cmd === "/block") {
      await blockUser(senderId);
      return send(chatId, "🚫 Заблоковано. Ця людина більше не зможе тобі писати.");
    }
    await unblockUser(senderId);
    return send(chatId, "✅ Розблоковано.");
  }

  if (!replied) {
    return send(chatId, "Щоб відповісти людині, свайпни по її повідомленню (Reply) і напиши відповідь.\nДопомога: /help");
  }

  const senderId = await findSender(replied.message_id);
  if (!senderId) {
    return send(chatId, "Не можу визначити, кому відповісти: повідомлення старе або не від анонімного користувача.");
  }

  const res = await deliverReply(senderId, msg);
  if (!res.ok) {
    console.error("reply delivery failed:", res.description);
    return send(chatId, `Не вдалося доставити 😕 Можливо, людина заблокувала бота.\nПричина від Telegram: ${res.description}`);
  }
  // Запам'ятовуємо, щоб відповідь можна було відредагувати
  await saveReply(msg.message_id, senderId, res.result.message_id, mediaOf(msg) && mediaOf(msg).uid);
  return ack(chatId, msg.message_id, "✅ Відповідь надіслано");
}

// Власниця відредагувала свою відповідь: оновлюємо її в людини
async function handleOwnerEdit(msg) {
  const row = await findReply(msg.message_id);
  if (!row) return;
  const out = await applyEdit(row.sender_id, row.delivered_msg_id, msg, REPLY_HEAD, row.muid);
  if (!out) return;
  if (isFailure(out)) {
    console.error("edit reply failed:", out.res.description);
    return send(msg.chat.id, `Не вдалося змінити відповідь у людини 😕\n${out.res.description}`);
  }
  if (out.muid) {
    await sb(`anon_replies?owner_msg_id=eq.${msg.message_id}`, {
      method: "PATCH",
      body: JSON.stringify({ muid: out.muid }),
    });
  }
  return ack(msg.chat.id, msg.message_id);
}

// ---------- Відправник ----------
async function handleSender(msg, cmd) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  if (cmd === "/start" || cmd === "/help") return send(chatId, SENDER_WELCOME);

  if (OWNER_ID === "") {
    return send(chatId, "Бот ще не налаштований. Спробуй пізніше 🙏");
  }

  // Заблокованим не відповідаємо взагалі
  if (await isBlocked(userId)) return;

  if (cmd) return send(chatId, "Просто надішли повідомлення, і воно дійде анонімно 🙂");

  if ((await recentCount(userId)) >= LIMIT_PER_MIN) {
    return send(chatId, "Занадто багато повідомлень за короткий час. Зачекай хвилину 🙏");
  }

  const res = await deliverToOwner(msg);
  if (!res.ok) {
    console.error("delivery to owner failed:", res.description);
    const hint = /VOICE_MESSAGES_FORBIDDEN/i.test(res.description || "")
      ? "\nЦе пов'язано з налаштуваннями приватності: Налаштування → Конфіденційність → Голосові повідомлення."
      : "";
    await alertOwner(
      `⚠️ Не вдалося доставити тобі анонімне повідомлення.\nПричина від Telegram: ${res.description}${hint}`
    );
    return send(chatId, "Не вдалося доставити повідомлення 😕 Спробуй пізніше.");
  }

  const m = mediaOf(msg);
  await saveMapping(res.result.message_id, userId, msg.message_id, m && m.uid);
  return send(chatId, "✅ Надіслано анонімно");
}

// Людина відредагувала своє повідомлення: оновлюємо його копію в чаті власниці
async function handleSenderEdit(msg) {
  if (OWNER_ID === "" || (await isBlocked(msg.from.id))) return;
  const row = await findOwnerCopy(msg.from.id, msg.message_id);
  if (!row) return;
  const out = await applyEdit(OWNER_ID, row.owner_msg_id, msg, "", row.muid);
  if (!out) return;
  if (isFailure(out)) {
    console.error("edit copy failed:", out.res.description);
    return;
  }
  if (out.muid) {
    await sb(`anon_msgs?owner_msg_id=eq.${row.owner_msg_id}`, {
      method: "PATCH",
      body: JSON.stringify({ muid: out.muid }),
    });
  }
}

// ---------- Головна логіка ----------
async function handleUpdate(update) {
  if (update.edited_message) {
    const em = update.edited_message;
    if (!em.from || em.chat.type !== "private") return;
    const isOwnerEdit = OWNER_ID !== "" && String(em.from.id) === OWNER_ID;
    return isOwnerEdit ? handleOwnerEdit(em) : handleSenderEdit(em);
  }

  const msg = update.message;
  // Працюємо лише в особистих чатах
  if (!msg || !msg.from || msg.chat.type !== "private") return;

  const userId = msg.from.id;
  const text = (msg.text || "").trim();
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : "";

  if (cmd === "/id") return send(msg.chat.id, `Твій Telegram ID: ${userId}`);

  const isOwner = OWNER_ID !== "" && String(userId) === OWNER_ID;
  return isOwner ? handleOwner(msg, cmd) : handleSender(msg, cmd);
}

// ---------- Точка входу для Vercel ----------
module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(200).send("OK");

  // Перевірка, що запит справді від Telegram
  if (SECRET && req.headers["x-telegram-bot-api-secret-token"] !== SECRET) {
    return res.status(401).send("Unauthorized");
  }

  try {
    await handleUpdate(req.body);
  } catch (e) {
    console.error(e);
  }
  res.status(200).send("OK");
};
