import express from "express";
import { Telegraf } from "telegraf";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import { google } from "googleapis";

const MAX_COMMENTS = 2;

// Firebase Web Yapılandırması (ndiviai-bot)
const firebaseConfig = {
  apiKey: "AIzaSyBQ-RhtWFKdwoSPqmMUopDWS7HlepA-Gd4",
  authDomain: "ndiviai-bot.firebaseapp.com",
  projectId: "ndiviai-bot",
  storageBucket: "ndiviai-bot.firebasestorage.app",
  messagingSenderId: "506176019792",
  appId: "1:506176019792:web:8c2cc71cfa9b987170a055",
};

// 1. Ortam Değişkenleri Kontrolü
const {
  BOT_TOKEN,
  GEMINI_API_KEY,
  FIREBASE_SERVICE_ACCOUNT,
  VERIFIED_CHANNELS = "",
  YOUTUBE_CLIENT_ID = "",
  YOUTUBE_CLIENT_SECRET = "",
  YOUTUBE_REDIRECT_URI = "https://ndiviai-telegram-bot.onrender.com/oauth2callback",
  PORT = 3000,
} = process.env;

if (!BOT_TOKEN) {
  console.error("HATA: BOT_TOKEN tanımlı değil.");
  process.exit(1);
}
if (!GEMINI_API_KEY) {
  console.error("HATA: GEMINI_API_KEY tanımlı değil.");
  process.exit(1);
}

// 2. Firebase Firestore Başlatma (Kalıcı Veritabanı)
if (!admin.apps.length) {
  if (FIREBASE_SERVICE_ACCOUNT) {
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
    } catch (err) {
      console.error("HATA: FIREBASE_SERVICE_ACCOUNT geçerli bir JSON değil.", err);
      process.exit(1);
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: serviceAccount.project_id || firebaseConfig.projectId,
      storageBucket: firebaseConfig.storageBucket,
    });
  } else {
    console.warn(
      "UYARI: FIREBASE_SERVICE_ACCOUNT bulunamadı, proje kimliğiyle varsayılan başlatma deneniyor."
    );
    admin.initializeApp({
      projectId: firebaseConfig.projectId,
      storageBucket: firebaseConfig.storageBucket,
    });
  }
}

const db = admin.firestore();
const verifiedChannelsCol = db.collection("verified_channels");
const userUsageCol = db.collection("user_usage");

const envVerifiedChannels = new Set(
  VERIFIED_CHANNELS.split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

// 3. Gemini AI Başlatma (NdiviAI)
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// 4. YouTube OAuth 2.0 İstemcisi
function createOAuthClient() {
  if (!YOUTUBE_CLIENT_ID || !YOUTUBE_CLIENT_SECRET) return null;
  return new google.auth.OAuth2(
    YOUTUBE_CLIENT_ID,
    YOUTUBE_CLIENT_SECRET,
    YOUTUBE_REDIRECT_URI
  );
}

const baseOAuthClient = createOAuthClient();

// 5. Telegram Bot Başlatma
const bot = new Telegraf(BOT_TOKEN);

async function getOrCreateUserUsage(userId) {
  const docId = String(userId);
  const docRef = userUsageCol.doc(docId);
  const snap = await docRef.get();

  if (!snap.exists) {
    const initialData = {
      userId: docId,
      projectId: firebaseConfig.projectId,
      step: "AWAITING_CHANNEL_VERIFY",
      activeChannelId: null,
      activeChannelTitle: null,
      commentsSent: 0,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await docRef.set(initialData);
    return initialData;
  }

  return snap.data();
}

async function updateUserUsage(userId, patch) {
  const docId = String(userId);
  await userUsageCol.doc(docId).set(
    {
      ...patch,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

async function verifyChannelOwnership(channelId, telegramUserId) {
  const cleanId = channelId.trim();
  if (!cleanId) return false;

  const existingDoc = await verifiedChannelsCol.doc(cleanId).get();
  if (existingDoc.exists) {
    const data = existingDoc.data();
    return data.ownerTelegramId === String(telegramUserId) || data.verified === true;
  }

  if (envVerifiedChannels.has(cleanId)) {
    await verifiedChannelsCol.doc(cleanId).set({
      channelId: cleanId,
      ownerTelegramId: String(telegramUserId),
      verified: true,
      method: "env_allowlist",
      verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return true;
  }

  return false;
}

async function generateNdiviComment(topicOrVideo, commentNumber) {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: `Video / Konu: "${topicOrVideo}". Bu içerik için ${commentNumber}. kısa, doğal ve samimi YouTube yorumunu yaz.`,
    config: {
      systemInstruction:
        "Sen NdiviAI adında yapay zeka asistanısın. YouTube videolarına doğal, saygılı, kısa ve spam içermeyen Türkçe yorumlar yazarsın. Gereksiz emoji yığını kullanma.",
      temperature: 0.7,
    },
  });

  return response.text?.trim() || "İçerik gayet anlaşılır ve keyifli olmuş.";
}

bot.start(async (ctx) => {
  const userId = ctx.from.id;
  await updateUserUsage(userId, {
    step: "AWAITING_CHANNEL_VERIFY",
    activeChannelId: null,
  });

  const oauthHint = baseOAuthClient
    ? "\n• YouTube hesabınla doğrudan doğrulamak için: /auth"
    : "";

  await ctx.reply(
    "Selam! Ben NdiviAI.\n\n" +
      "İşleme başlamadan önce kanal doğrulaması yapmalıyız.\n" +
      "• Onaylı Kanal ID yazabilirsin (örnek: UCxxxxxxxxxxxxxxxxxxxxxx)" +
      oauthHint
  );
});

bot.command("verify", async (ctx) => {
  const userId = ctx.from.id;
  await updateUserUsage(userId, {
    step: "AWAITING_CHANNEL_VERIFY",
  });

  await ctx.reply(
    "Doğrulamak istediğin YouTube Kanal ID'sini yaz veya /auth komutunu kullan."
  );
});

bot.command("status", async (ctx) => {
  const usage = await getOrCreateUserUsage(ctx.from.id);
  const remaining = Math.max(0, MAX_COMMENTS - (usage.commentsSent || 0));

  await ctx.reply(
    `📊 NdiviAI Durum Bilgisi:\n` +
      `• Aşama: ${usage.step}\n` +
      `• Aktif Kanal: ${usage.activeChannelTitle ? `${usage.activeChannelTitle} (${usage.activeChannelId})` : usage.activeChannelId || "Doğrulanmadı"}\n` +
      `• Kullanılan Yorum: ${usage.commentsSent || 0}/${MAX_COMMENTS}\n` +
      `• Kalan Hak: ${remaining}`
  );
});

bot.command("reset", async (ctx) => {
  const userId = ctx.from.id;
  await updateUserUsage(userId, {
    step: "AWAITING_CHANNEL_VERIFY",
    activeChannelId: null,
    activeChannelTitle: null,
  });

  await ctx.reply(
    "Oturum sıfırlandı. Yeni bir kanal doğrulamak için /auth yapabilir veya Kanal ID gönderebilirsin."
  );
});

bot.command("auth", async (ctx) => {
  if (!baseOAuthClient) {
    return ctx.reply(
      "YouTube OAuth değişkenleri (YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET) henüz eklenmemiş."
    );
  }

  const authUrl = baseOAuthClient.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.force-ssl"],
    state: String(ctx.from.id),
  });

  await ctx.reply(
    `YouTube kanal sahipliğini doğrulamak için şu bağlantıyı aç ve Google hesabınla izin ver:\n${authUrl}`
  );
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();
  if (!text) return;

  const usage = await getOrCreateUserUsage(userId);

  if (usage.step === "AWAITING_CHANNEL_VERIFY") {
    const isValid = await verifyChannelOwnership(text, userId);

    if (!isValid) {
      return ctx.reply(
        `❌ "${text}" kanalı doğrulanamadı.\n` +
          "Kanalın sana ait olduğunu doğrulamak için /auth ile YouTube hesabını bağla veya onaylı Kanal ID gir."
      );
    }

    await updateUserUsage(userId, {
      step: "READY_TO_COMMENT",
      activeChannelId: text,
    });

    const remaining = Math.max(0, MAX_COMMENTS - (usage.commentsSent || 0));
    return ctx.reply(
      `✅ Kanal doğrulandı: ${text}\n` +
        `NdiviAI hazır. Kalan yorum hakkın: ${remaining}/${MAX_COMMENTS}\n\n` +
        "Yorum üretmek istediğin video başlığını veya konuyu yaz:"
    );
  }

  if (usage.step !== "READY_TO_COMMENT" || !usage.activeChannelId) {
    return ctx.reply(
      "⚠️ Önce kanal doğrulaması yapmalısın. /auth veya /verify komutunu kullan."
    );
  }

  const currentSent = usage.commentsSent || 0;
  if (currentSent >= MAX_COMMENTS) {
    return ctx.reply(
      `🛑 Maksimum ${MAX_COMMENTS} yorum sınırına ulaştın (${currentSent}/${MAX_COMMENTS}).\n` +
        "Yeni yorum hakkı tanımlanmadan daha fazla yorum üretilemez."
    );
  }

  await ctx.sendChatAction("typing");

  try {
    const nextCount = currentSent + 1;
    const commentText = await generateNdiviComment(text, nextCount);

    await updateUserUsage(userId, {
      commentsSent: nextCount,
      lastTopic: text,
    });

    const remaining = Math.max(0, MAX_COMMENTS - nextCount);

    await ctx.reply(
      `🤖 NdiviAI Yorum #${nextCount}/${MAX_COMMENTS}\n` +
        `📺 Kanal: ${usage.activeChannelId}\n\n` +
        `"${commentText}"\n\n` +
        `Kalan yorum hakkı: ${remaining}`
    );
  } catch (err) {
    console.error("Yorum üretim hatası:", err);
    await ctx.reply("NdiviAI yorum üretirken bir hata oluştu, tekrar dener misin?");
  }
});

// 6. Express Sunucusu (Health Check + OAuth2 Callback)
const app = express();

app.get("/", (_req, res) => {
  res.status(200).send("NdiviAI Telegram Bot aktif.");
});

app.get("/oauth2callback", async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.status(400).send(`Yetkilendirme iptal edildi veya hata oluştu: ${error}`);
  }
  if (!code || !state) {
    return res.status(400).send("Eksik 'code' veya 'state' parametresi.");
  }
  if (!baseOAuthClient) {
    return res.status(500).send("Sunucuda YouTube OAuth istemcisi yapılandırılmamış.");
  }

  const telegramUserId = String(state);

  try {
    const client = createOAuthClient();
    const { tokens } = await client.getToken(String(code));
    client.setCredentials(tokens);

    const youtube = google.youtube({ version: "v3", auth: client });
    const channelRes = await youtube.channels.list({
      part: ["snippet"],
      mine: true,
    });

    const channel = channelRes.data.items?.[0];
    if (!channel?.id) {
      return res
        .status(404)
        .send("Bu Google hesabına bağlı bir YouTube kanalı bulunamadı.");
    }

    const channelId = channel.id;
    const channelTitle = channel.snippet?.title || channelId;

    await verifiedChannelsCol.doc(channelId).set(
      {
        channelId,
        channelTitle,
        ownerTelegramId: telegramUserId,
        verified: true,
        method: "youtube_oauth",
        tokens: {
          access_token: tokens.access_token || null,
          refresh_token: tokens.refresh_token || null,
          scope: tokens.scope || null,
          token_type: tokens.token_type || null,
          expiry_date: tokens.expiry_date || null,
        },
        verifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    await updateUserUsage(telegramUserId, {
      step: "READY_TO_COMMENT",
      activeChannelId: channelId,
      activeChannelTitle: channelTitle,
    });

    await bot.telegram.sendMessage(
      telegramUserId,
      `✅ YouTube kanal sahipliği doğrulandı!\n` +
        `📺 Kanal: ${channelTitle} (${channelId})\n\n` +
        `Artık yorum üretmek istediğin video başlığını veya konuyu yazabilirsin (En fazla ${MAX_COMMENTS} yorum hakkın var).`
    );

    return res
      .status(200)
      .send(
        `Kanal doğrulandı (${channelTitle}). Telegram'a dönüp NdiviAI ile devam edebilirsin.`
      );
  } catch (err) {
    console.error("OAuth2 callback hatası:", err);
    return res
      .status(500)
      .send("YouTube doğrulama sırasında bir hata oluştu. Lütfen tekrar dene.");
  }
});

app.listen(PORT, () => {
  console.log(`HTTP sunucusu ${PORT} portunda çalışıyor.`);
});

bot.launch();
console.log("NdiviAI Telegram botu başlatıldı.");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
