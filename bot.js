import express from "express";
import { Telegraf } from "telegraf";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import { google } from "googleapis";

const MAX_COMMENTS = 2;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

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
  YOUTUBE_API_KEY = "",
  FIREBASE_SERVICE_ACCOUNT,
  YOUTUBE_CLIENT_ID = "",
  YOUTUBE_CLIENT_SECRET = "",
  YOUTUBE_REDIRECT_URI = "https://ndiviai-telegram-bot.onrender.com/oauth2callback",
  BOT_YOUTUBE_REFRESH_TOKEN = "",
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

function extractVideoId(input) {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  const match = trimmed.match(
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/
  );
  return match?.[1] || null;
}

function parseChannelInput(rawInput) {
  const input = rawInput.trim();

  if (/^UC[a-zA-Z0-9_-]{20,}$/.test(input)) {
    return { type: "id", value: input };
  }

  const channelIdMatch = input.match(/youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,})/i);
  if (channelIdMatch?.[1]) {
    return { type: "id", value: channelIdMatch[1] };
  }

  const handleUrlMatch = input.match(/youtube\.com\/@([a-zA-Z0-9._-]+)/i);
  if (handleUrlMatch?.[1]) {
    return { type: "handle", value: `@${handleUrlMatch[1]}` };
  }

  if (/^@[a-zA-Z0-9._-]+$/.test(input)) {
    return { type: "handle", value: input };
  }

  return null;
}

function formatErrorReason(err) {
  const nestedError = err?.response?.data?.error;
  if (nestedError?.message) {
    const reason = nestedError?.errors?.[0]?.reason;
    return reason ? `${nestedError.message} (${reason})` : nestedError.message;
  }

  const rawMsg = err?.message || "Bilinmeyen hata";
  try {
    const parsed = JSON.parse(rawMsg);
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // düz metin
  }
  return rawMsg;
}

async function getBotYouTubeClient(forceRefresh = false) {
  const docRef = systemConfigCol.doc("bot_account");
  const doc = await docRef.get();
  const savedData = doc.exists ? doc.data() : null;

  let tokens = savedData?.tokens || null;
  if (!tokens && BOT_YOUTUBE_REFRESH_TOKEN && baseOAuthClient) {
    tokens = { refresh_token: BOT_YOUTUBE_REFRESH_TOKEN };
  }

  if (!tokens || !baseOAuthClient) return null;

  const client = createOAuthClient();
  client.setCredentials(tokens);

  client.on("tokens", async (newTokens) => {
    const mergedTokens = {
      ...(tokens || {}),
      ...newTokens,
      refresh_token: newTokens.refresh_token || tokens?.refresh_token || null,
    };
    tokens = mergedTokens;
    await docRef.set(
      {
        tokens: mergedTokens,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });

  if (forceRefresh) {
    const { credentials } = await client.refreshAccessToken();
    const mergedTokens = {
      ...(tokens || {}),
      ...credentials,
      refresh_token: credentials.refresh_token || tokens?.refresh_token || null,
    };
    tokens = mergedTokens;
    client.setCredentials(mergedTokens);

    await docRef.set(
      {
        tokens: mergedTokens,
        lastRefreshedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  return {
    oauthClient: client,
    youtube: google.youtube({ version: "v3", auth: client }),
    botChannelId: savedData?.channelId || null,
    botChannelTitle: savedData?.channelTitle || "NdiviAI",
  };
}

function getPublicYouTubeClient(botAccount) {
  if (botAccount?.youtube) return botAccount.youtube;
  if (YOUTUBE_API_KEY) {
    return google.youtube({ version: "v3", auth: YOUTUBE_API_KEY });
  }
  return null;
}

async function resolveYouTubeChannel(publicYouTube, parsedInput) {
  if (!publicYouTube || !parsedInput) return null;

  if (parsedInput.type === "id") {
    const res = await publicYouTube.channels.list({
      part: ["snippet"],
      id: [parsedInput.value],
    });
    const ch = res.data.items?.[0];
    if (!ch?.id) return null;
    return {
      channelId: ch.id,
      title: ch.snippet?.title || ch.id,
      handle: ch.snippet?.customUrl || null,
    };
  }

  if (parsedInput.type === "handle") {
    const cleanHandle = parsedInput.value.replace(/^@/, "");
    const res = await publicYouTube.channels.list({
      part: ["snippet"],
      forHandle: cleanHandle,
    });
    const ch = res.data.items?.[0];
    if (!ch?.id) return null;
    return {
      channelId: ch.id,
      title: ch.snippet?.title || ch.id,
      handle: ch.snippet?.customUrl || `@${cleanHandle}`,
    };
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
      step: "AWAITING_CHANNEL_INPUT",
      activeChannelId: null,
      activeChannelTitle: null,
      activeChannelHandle: null,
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

async function getVideoDetails(publicYouTube, videoId) {
  const res = await publicYouTube.videos.list({
    part: ["snippet"],
    id: [videoId],
  });
  const video = res.data.items?.[0];
  if (!video) return null;

  return {
    videoId,
    title: video.snippet?.title || "YouTube Videosu",
    channelId: video.snippet?.channelId || "",
    channelTitle: video.snippet?.channelTitle || "",
  };
}

// NdiviAI ile yorum üretimi ve sonuna *Free Trial* etiketi ekleme
async function generateNdiviComment(videoTitle, commentNumber) {
  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: `Video Başlığı: "${videoTitle}". Bu video için ${commentNumber}. kısa, doğal ve samimi Türkçe YouTube yorumunu yaz.`,
    config: {
      systemInstruction:
        "Sen NdiviAI adında yapay zeka asistanısın. YouTube videolarına doğal, saygılı, kısa ve spam içermeyen Türkçe yorumlar yazarsın. Gereksiz emoji yığını kullanma.",
      temperature: 0.7,
    },
  });

  const baseComment =
    response.text?.trim() || "Emeğine sağlık, gayet güzel bir video olmuş.";
  return `${baseComment}\n\n*Free Trial*`;
}

bot.start(async (ctx) => {
  await updateUserUsage(ctx.from.id, {
    step: "AWAITING_CHANNEL_INPUT",
    activeChannelId: null,
    activeChannelTitle: null,
    activeChannelHandle: null,
  });

  await ctx.reply(
    "Selam! Ben NdiviAI.\n\n" +
      "1️⃣ Kanalını bağlamak için kanal linkini, @kullaniciadi bilgisini veya UC... Kanal ID'sini gönder.\n" +
      "2️⃣ Kanalın tanımlandıktan sonra o kanaldaki bir videonun linkini gönder; NdiviAI yorum atsın (En fazla 2 yorum)."
  );
});

bot.command("refresh", async (ctx) => {
  const userId = ctx.from.id;
  await ctx.sendChatAction("typing");

  let botTokenStatus = "Bot hesabı henüz bağlanmamış (/bot_auth).";
  try {
    const refreshedBot = await getBotYouTubeClient(true);
    if (refreshedBot) {
      botTokenStatus = `✅ Bot hesabı (${refreshedBot.botChannelTitle}) korundu ve token yenilendi.`;
    }
  } catch (err) {
    const errMsg = formatErrorReason(err);
    botTokenStatus = `⚠️ Bot hesabı korundu ama token yenilenemedi: ${errMsg} (Gerekirse /bot_auth ile tekrar bağla).`;
  }

  await updateUserUsage(userId, {
    step: "AWAITING_CHANNEL_INPUT",
    activeChannelId: null,
    activeChannelTitle: null,
    activeChannelHandle: null,
  });

  await ctx.reply(
    `🔄 Yenileme tamamlandı!\n` +
      `${botTokenStatus}\n\n` +
      `Yorum hakların veritabanında korundu. Yeni kanal linki, @handle veya Kanal ID gönderebilirsin.`
  );
});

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
      "Bu linki yalnızca NdiviAI bot hesabıyla açıp izin ver:\n\n" +
      authUrl
  );
});

bot.command("status", async (ctx) => {
  const usage = await getOrCreateUserUsage(ctx.from.id);
  const botAcc = await getBotYouTubeClient(false);
  const remaining = Math.max(0, MAX_COMMENTS - (usage.commentsSent || 0));

  await ctx.reply(
    `📊 NdiviAI Durum:\n` +
      `• Model: ${GEMINI_MODEL}\n` +
      `• Kanalın: ${usage.activeChannelTitle || "Tanımlanmadı"} (${usage.activeChannelId || "-"})\n` +
      `• Bot Hesabı: ${botAcc ? `${botAcc.botChannelTitle} (Kalıcı Bağlı ✅)` : "Bağlı değil ❌ (/bot_auth)"}\n` +
      `• Kullanılan Yorum: ${usage.commentsSent || 0}/${MAX_COMMENTS} (Kalan: ${remaining})`
  );
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();
  if (!text || text.startsWith("/")) return;

  const usage = await getOrCreateUserUsage(userId);
  const botAccount = await getBotYouTubeClient(false);
  const publicYouTube = getPublicYouTubeClient(botAccount);

  if (!publicYouTube) {
    return ctx.reply(
      "⚠️ YouTube verisi okunamıyor. Lütfen /bot_auth ile bot hesabını bağla veya YOUTUBE_API_KEY tanımla."
    );
  }

  if (usage.step === "AWAITING_CHANNEL_INPUT" || !usage.activeChannelId) {
    const parsed = parseChannelInput(text);
    if (!parsed) {
      return ctx.reply(
        "Geçerli bir kanal bilgisi girmedin.\n" +
          "Örnekler:\n" +
          "• https://www.youtube.com/@ornekkanal\n" +
          "• @ornekkanal\n" +
          "• UCxxxxxxxxxxxxxxxxxxxxxx"
      );
    }

    await ctx.sendChatAction("typing");

    try {
      const channelInfo = await resolveYouTubeChannel(publicYouTube, parsed);
      if (!channelInfo) {
        return ctx.reply(
          `❌ "${text}" bilgisine ait herkese açık bir YouTube kanalı bulunamadı.`
        );
      }

      await verifiedChannelsCol.doc(channelInfo.channelId).set(
        {
          channelId: channelInfo.channelId,
          channelTitle: channelInfo.title,
          handle: channelInfo.handle,
          linkedByTelegramId: String(userId),
          verified: true,
          method: "public_channel_lookup",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await updateUserUsage(userId, {
        step: "READY_TO_COMMENT",
        activeChannelId: channelInfo.channelId,
        activeChannelTitle: channelInfo.title,
        activeChannelHandle: channelInfo.handle,
      });

      const remaining = Math.max(0, MAX_COMMENTS - (usage.commentsSent || 0));

      return ctx.reply(
        `✅ Kanal tanımlandı: ${channelInfo.title}\n` +
          `🆔 Kanal ID: ${channelInfo.channelId}\n` +
          `💬 Kalan yorum hakkın: ${remaining}/${MAX_COMMENTS}\n\n` +
          "Şimdi bu kanaldaki bir videonun linkini gönder:"
      );
    } catch (err) {
      console.error("Kanal doğrulama hatası:", err?.response?.data || err);
      return ctx.reply("Kanal kontrol edilirken bir hata oluştu, tekrar dener misin?");
    }
  }

  const currentSent = usage.commentsSent || 0;
  if (currentSent >= MAX_COMMENTS) {
    return ctx.reply(
      `🛑 Maksimum ${MAX_COMMENTS} yorum sınırına ulaştın (${currentSent}/${MAX_COMMENTS}).`
    );
  }

  if (!botAccount?.youtube) {
    return ctx.reply(
      "⚠️ Yorum gönderecek NdiviAI bot hesabı bağlı değil. Yönetici /bot_auth ile bağlamalı."
    );
  }

  const videoId = extractVideoId(text);
  if (!videoId) {
    return ctx.reply(
      "Lütfen yorum atılacak YouTube videosunun linkini gönder (örnek: https://youtu.be/xxxxxxxxxxx)."
    );
  }

  await ctx.sendChatAction("typing");

  try {
    const videoInfo = await getVideoDetails(publicYouTube, videoId);
    if (!videoInfo) {
      return ctx.reply("❌ Video bulunamadı veya gizli. Linki kontrol edip tekrar dene.");
    }

    if (videoInfo.channelId !== usage.activeChannelId) {
      return ctx.reply(
        `❌ Bu video tanımladığın kanala ait değil!\n` +
          `• Kanalın: ${usage.activeChannelTitle || usage.activeChannelId}\n` +
          `• Videonun Kanalı: ${videoInfo.channelTitle} (${videoInfo.channelId})\n\n` +
          "Yalnızca kendi kanalındaki videoların linkini gönderebilirsin."
      );
    }

    const nextCount = currentSent + 1;
    const commentText = await generateNdiviComment(videoInfo.title, nextCount);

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
    const apiReason = formatErrorReason(err);
    console.error("Yorum gönderme hatası:", err?.response?.data || err);
    await ctx.reply(
      `❌ Yorum gönderilemedi.\nSebep: ${apiReason}\n` +
        `İstersen /refresh yazıp token'ı yenileyebilirsin.`
    );
  }
});

async function launchBotWithRetry() {
  try {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch();
    console.log("NdiviAI Telegram botu başlatıldı.");
  } catch (err) {
    const isConflict =
      err?.response?.error_code === 409 ||
      String(err?.message || "").includes("409");
    console.error("Bot başlatma hatası:", err?.message || err);

    if (isConflict) {
      console.warn("409 Conflict algılandı, 5 saniye sonra tekrar denenecek...");
      setTimeout(launchBotWithRetry, 5000);
    }
  }
}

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
        .send("Bu Google hesabında aktif bir YouTube kanalı bulunamadı.");
    }

    const channelId = channel.id;
    const channelTitle = channel.snippet?.title || channelId;

    if (mode === "bot_setup") {
      const existingDoc = await systemConfigCol.doc("bot_account").get();
      const existingTokens = existingDoc.exists ? existingDoc.data()?.tokens : null;

      const finalTokens = {
        ...(existingTokens || {}),
        ...tokens,
        refresh_token: tokens.refresh_token || existingTokens?.refresh_token || null,
      };

      await systemConfigCol.doc("bot_account").set(
        {
          channelId,
          channelTitle,
          tokens: finalTokens,
          configuredBy: telegramUserId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await bot.telegram.sendMessage(
        telegramUserId,
        `🤖 NdiviAI bot hesabı kalıcı olarak kaydedildi!\n` +
          `📺 Yorum Atacak Kanal: ${channelTitle} (${channelId})`
      );

      return res
        .status(200)
        .send(`NdiviAI bot hesabı kaydedildi (${channelTitle}). Telegram'a dönebilirsin.`);
    }

    return res
      .status(200)
      .send("Bu callback artık yalnızca NdiviAI bot hesabı içindir.");
  } catch (err) {
    console.error("OAuth callback hatası:", err);
    return res.status(500).send("Bot hesabı kaydedilirken hata oluştu.");
  }
});

app.listen(PORT, () => {
  console.log(`HTTP sunucusu ${PORT} portunda çalışıyor.`);
  launchBotWithRetry();
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
