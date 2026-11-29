import express from "express";
import { Telegraf } from "telegraf";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import { google } from "googleapis";

const MAX_COMMENTS = 2;

const firebaseConfig = {
  apiKey: "AIzaSyBQ-RhtWFKdwoSPqmMUopDWS7HlepA-Gd4",
  authDomain: "ndiviai-bot.firebaseapp.com",
  projectId: "ndiviai-bot",
  storageBucket: "ndiviai-bot.firebasestorage.app",
  messagingSenderId: "506176019792",
  appId: "1:506176019792:web:8c2cc71cfa9b987170a055",
};

const {
  BOT_TOKEN,
  GEMINI_API_KEY,
  FIREBASE_SERVICE_ACCOUNT,
  VERIFIED_CHANNELS = "",
  YOUTUBE_CLIENT_ID = "",
  YOUTUBE_CLIENT_SECRET = "",
  YOUTUBE_REDIRECT_URI = "https://ndiviai-telegram-bot.onrender.com/oauth2callback",
  ADMIN_TELEGRAM_ID = "",
  PORT = 3000,
} = process.env;

if (!BOT_TOKEN || !GEMINI_API_KEY) {
  console.error("HATA: BOT_TOKEN veya GEMINI_API_KEY eksik.");
  process.exit(1);
}

if (!admin.apps.length) {
  if (FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: serviceAccount.project_id || firebaseConfig.projectId,
    });
  } else {
    admin.initializeApp({ projectId: firebaseConfig.projectId });
  }
}

const db = admin.firestore();
const verifiedChannelsCol = db.collection("verified_channels");
const userUsageCol = db.collection("user_usage");
const systemConfigCol = db.collection("system_config");

const envVerifiedChannels = new Set(
  VERIFIED_CHANNELS.split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

function createOAuthClient() {
  if (!YOUTUBE_CLIENT_ID || !YOUTUBE_CLIENT_SECRET) return null;
  return new google.auth.OAuth2(
    YOUTUBE_CLIENT_ID,
    YOUTUBE_CLIENT_SECRET,
    YOUTUBE_REDIRECT_URI
  );
}

const baseOAuthClient = createOAuthClient();
const bot = new Telegraf(BOT_TOKEN);

// YouTube video linkinden veya metinden 11 haneli Video ID çıkarır
function extractVideoId(input) {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/,
  ];
  for (const regex of patterns) {
    const match = trimmed.match(regex);
    if (match?.[1]) return match[1];
  }
  return null;
}

async function getOrCreateUserUsage(userId) {
  const docId = String(userId);
  const docRef = userUsageCol.doc(docId);
  const snap = await docRef.get();

  if (!snap.exists) {
    const initialData = {
      userId: docId,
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
  await userUsageCol.doc(String(userId)).set(
    {
      ...patch,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

// NdiviAI Bot Hesabı OAuth istemcisini Firestore'dan yükler
async function getBotYouTubeClient() {
  const doc = await systemConfigCol.doc("bot_account").get();
  if (!doc.exists) return null;

  const data = doc.data();
  if (!data?.tokens) return null;

  const client = createOAuthClient();
  client.setCredentials(data.tokens);

  client.on("tokens", async (newTokens) => {
    await systemConfigCol.doc("bot_account").set(
      {
        tokens: { ...data.tokens, ...newTokens },
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });

  return {
    youtube: google.youtube({ version: "v3", auth: client }),
    botChannelTitle: data.channelTitle || "NdiviAI",
  };
}

// Videonun başlığını ve hangi kanala ait olduğunu getirir
async function getVideoDetails(youtubeClient, videoId) {
  const res = await youtubeClient.videos.list({
    part: ["snippet"],
    id: [videoId],
  });
  const video = res.data.items?.[0];
  if (!video) return null;

  return {
    videoId,
    title: video.snippet?.title || "YouTube Videosu",
    description: video.snippet?.description || "",
    channelId: video.snippet?.channelId || "",
    channelTitle: video.snippet?.channelTitle || "",
  };
}

// NdiviAI ile yorum üretimi
async function generateNdiviComment(videoTitle, commentNumber) {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: `Video Başlığı: "${videoTitle}". Bu video için ${commentNumber}. kısa, doğal ve samimi Türkçe YouTube yorumunu yaz.`,
    config: {
      systemInstruction:
        "Sen NdiviAI adında yapay zeka asistanısın. YouTube videolarına doğal, saygılı, kısa ve spam içermeyen Türkçe yorumlar yazarsın. Gereksiz emoji yığını kullanma.",
      temperature: 0.7,
    },
  });

  return response.text?.trim() || "Emeğine sağlık, gayet güzel bir video olmuş.";
}

bot.start(async (ctx) => {
  await updateUserUsage(ctx.from.id, {
    step: "AWAITING_CHANNEL_VERIFY",
    activeChannelId: null,
  });

  await ctx.reply(
    "Selam! Ben NdiviAI.\n\n" +
      "1️⃣ Önce kendi YouTube kanalını doğrulamak için /auth yazıp bağlantıyı onayla.\n" +
      "2️⃣ Kanalın doğrulandıktan sonra kendi kanalındaki bir videonun linkini gönder; NdiviAI o videoya yorum atsın (En fazla 2 yorum)."
  );
});

// Kullanıcının kendi kanalını doğrulama linki
bot.command("auth", async (ctx) => {
  if (!baseOAuthClient) {
    return ctx.reply("YouTube OAuth ayarları sunucuda eksik.");
  }

  const statePayload = JSON.stringify({
    mode: "user_verify",
    telegramUserId: String(ctx.from.id),
  });

  const authUrl = baseOAuthClient.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.readonly"],
    state: Buffer.from(statePayload).toString("base64url"),
  });

  await ctx.reply(
    `Kendi YouTube kanalını doğrulamak için şu bağlantıyı aç:\n${authUrl}`
  );
});

// NdiviAI Botunun yorum atacağı Google/YouTube hesabını bağlama komutu
bot.command("bot_auth", async (ctx) => {
  if (ADMIN_TELEGRAM_ID && String(ctx.from.id) !== String(ADMIN_TELEGRAM_ID)) {
    return ctx.reply("Bu komut yalnızca bot yöneticisi içindir.");
  }
  if (!baseOAuthClient) {
    return ctx.reply("YouTube OAuth ayarları sunucuda eksik.");
  }

  const statePayload = JSON.stringify({
    mode: "bot_setup",
    telegramUserId: String(ctx.from.id),
  });

  const authUrl = baseOAuthClient.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.force-ssl"],
    state: Buffer.from(statePayload).toString("base64url"),
  });

  await ctx.reply(
    "🤖 NdiviAI BOT HESABI BAĞLAMA:\n" +
      "Bu linki NdiviAI'nin yorum atacağı YouTube hesabının açık olduğu tarayıcıda (veya gizli sekmede) açıp izin ver:\n\n" +
      authUrl
  );
});

bot.command("status", async (ctx) => {
  const usage = await getOrCreateUserUsage(ctx.from.id);
  const botAcc = await getBotYouTubeClient();
  const remaining = Math.max(0, MAX_COMMENTS - (usage.commentsSent || 0));

  await ctx.reply(
    `📊 NdiviAI Durum:\n` +
      `• Doğrulanan Kanalın: ${usage.activeChannelTitle || "Yok"} (${usage.activeChannelId || "-"})\n` +
      `• Yorum Atacak Bot Hesabı: ${botAcc ? `${botAcc.botChannelTitle} (Bağlı ✅)` : "Bağlı değil ❌ (/bot_auth)"}\n` +
      `• Kullanılan Yorum: ${usage.commentsSent || 0}/${MAX_COMMENTS} (Kalan: ${remaining})`
  );
});

bot.command("reset", async (ctx) => {
  await updateUserUsage(ctx.from.id, {
    step: "AWAITING_CHANNEL_VERIFY",
    activeChannelId: null,
    activeChannelTitle: null,
  });
  await ctx.reply("Kanal oturumu sıfırlandı. /auth ile tekrar kanal doğrulayabilirsin.");
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();
  if (!text || text.startsWith("/")) return;

  const usage = await getOrCreateUserUsage(userId);

  // Kanal henüz doğrulanmadıysa
  if (usage.step !== "READY_TO_COMMENT" || !usage.activeChannelId) {
    if (envVerifiedChannels.has(text)) {
      await updateUserUsage(userId, {
        step: "READY_TO_COMMENT",
        activeChannelId: text,
      });
      return ctx.reply(
        `✅ Kanal doğrulandı (${text}). Şimdi bu kanaldaki bir videonun linkini gönder:`
      );
    }

    return ctx.reply(
      "⚠️ Önce kendi YouTube kanalını doğrulamalısın. /auth komutunu kullan."
    );
  }

  // Maksimum 2 yorum sınırı kontrolü
  const currentSent = usage.commentsSent || 0;
  if (currentSent >= MAX_COMMENTS) {
    return ctx.reply(
      `🛑 Maksimum ${MAX_COMMENTS} yorum sınırına ulaştın (${currentSent}/${MAX_COMMENTS}).`
    );
  }

  // Bot hesabı bağlı mı kontrol et
  const botAccount = await getBotYouTubeClient();
  if (!botAccount) {
    return ctx.reply(
      "⚠️ NdiviAI yorum hesabı henüz bağlanmamış. Yönetici /bot_auth ile botun YouTube hesabını bağlamalı."
    );
  }

  // Video linki / ID kontrolü
  const videoId = extractVideoId(text);
  if (!videoId) {
    return ctx.reply(
      "Lütfen geçerli bir YouTube video linki gönder (örnek: https://youtu.be/xxxxxxxxxxx)."
    );
  }

  await ctx.sendChatAction("typing");

  try {
    const videoInfo = await getVideoDetails(botAccount.youtube, videoId);
    if (!videoInfo) {
      return ctx.reply("❌ Video bulunamadı. Linki kontrol edip tekrar dener misin?");
    }

    // Videonun gerçekten doğrulanmış kanala ait olup olmadığını kontrol et
    if (videoInfo.channelId !== usage.activeChannelId) {
      return ctx.reply(
        `❌ Bu video doğruladığın kanala ait değil!\n` +
          `• Doğruladığın Kanal: ${usage.activeChannelTitle || usage.activeChannelId}\n` +
          `• Videonun Kanalı: ${videoInfo.channelTitle} (${videoInfo.channelId})\n\n` +
          "Yalnızca kendi doğruladığın kanaldaki videolara yorum atabilirsin."
      );
    }

    const nextCount = currentSent + 1;
    const commentText = await generateNdiviComment(videoInfo.title, nextCount);

    // NdiviAI bot hesabıyla YouTube'a gerçek yorum gönder
    await botAccount.youtube.commentThreads.insert({
      part: ["snippet"],
      requestBody: {
        snippet: {
          videoId: videoInfo.videoId,
          topLevelComment: {
            snippet: {
              textOriginal: commentText,
            },
          },
        },
      },
    });

    await updateUserUsage(userId, {
      commentsSent: nextCount,
      lastVideoId: videoInfo.videoId,
    });

    const remaining = Math.max(0, MAX_COMMENTS - nextCount);

    await ctx.reply(
      `✅ Yorum YouTube'a gönderildi! (${nextCount}/${MAX_COMMENTS})\n` +
        `🤖 Yorumu Atan Hesap: ${botAccount.botChannelTitle}\n` +
        `🎬 Video: ${videoInfo.title}\n\n` +
        `💬 "${commentText}"\n\n` +
        `Kalan yorum hakkın: ${remaining}`
    );
  } catch (err) {
    console.error("Yorum gönderme hatası:", err?.response?.data || err);
    await ctx.reply(
      "❌ Yorum gönderilirken bir hata oluştu (Bot hesabında YouTube kanalı oluşturulmamış olabilir veya yorumlar kapalı olabilir)."
    );
  }
});

// Express Sunucusu
const app = express();

app.get("/", (_req, res) => {
  res.status(200).send("NdiviAI Telegram Bot aktif.");
});

app.get("/oauth2callback", async (req, res) => {
  const { code, state, error } = req.query;

  if (error) return res.status(400).send(`Yetkilendirme hatası: ${error}`);
  if (!code || !state) return res.status(400).send("Eksik parametre.");
  if (!baseOAuthClient) return res.status(500).send("OAuth istemcisi yok.");

  let parsedState;
  try {
    parsedState = JSON.parse(Buffer.from(String(state), "base64url").toString("utf8"));
  } catch {
    return res.status(400).send("Geçersiz state parametresi.");
  }

  const { mode, telegramUserId } = parsedState;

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
        .send("Bu Google hesabında aktif bir YouTube kanalı bulunamadı. Önce YouTube'da kanal oluştur.");
    }

    const channelId = channel.id;
    const channelTitle = channel.snippet?.title || channelId;

    // MOD 1: NdiviAI Botunun Yorum Atacağı Hesabı Kaydet
    if (mode === "bot_setup") {
      await systemConfigCol.doc("bot_account").set(
        {
          channelId,
          channelTitle,
          tokens,
          configuredBy: telegramUserId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await bot.telegram.sendMessage(
        telegramUserId,
        `🤖 NdiviAI bot hesabı başarıyla bağlandı!\n` +
          `📺 Yorum Atacak Kanal: ${channelTitle} (${channelId})\n\n` +
          `Artık kullanıcılar kendi kanalını doğrulayıp video linki attığında bu hesapla yorum yapılacak.`
      );

      return res
        .status(200)
        .send(`NdiviAI bot hesabı bağlandı (${channelTitle}). Telegram'a dönebilirsin.`);
    }

    // MOD 2: Kullanıcının Kendi Kanalını Doğrula
    await verifiedChannelsCol.doc(channelId).set(
      {
        channelId,
        channelTitle,
        ownerTelegramId: telegramUserId,
        verified: true,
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
      `✅ Kendi YouTube kanalın doğrulandı!\n` +
        `📺 Kanal: ${channelTitle} (${channelId})\n\n` +
        `Şimdi bu kanaldaki bir videonun linkini gönder; NdiviAI yorum atsın (En fazla ${MAX_COMMENTS} yorum).`
    );

    return res
      .status(200)
      .send(`Kanalın doğrulandı (${channelTitle}). Telegram'a dönebilirsin.`);
  } catch (err) {
    console.error("OAuth callback hatası:", err);
    return res.status(500).send("Doğrulama sırasında sunucu hatası oluştu.");
  }
});

app.listen(PORT, () => {
  console.log(`HTTP sunucusu ${PORT} portunda çalışıyor.`);
});

bot.launch();
console.log("NdiviAI Telegram botu başlatıldı.");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
