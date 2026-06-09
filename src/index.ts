import TelegramBot from "node-telegram-bot-api";
import Groq from "groq-sdk";
import * as dotenv from "dotenv";
import { google } from "googleapis";
import * as http from "http";
import * as url from "url";
import * as fs from "fs";
const pdfParse = require("pdf-parse");

dotenv.config();

const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN!, { polling: true });
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  "http://localhost:3001/auth/callback",
);

const TOKEN_PATH = "token.json";
let driveAuthorized = false;
let authServerStarted = false;

const ROOT_FOLDER_ID = "11guFckWJQAeGgqds0rQh35Uw6KFu2CCj";

if (fs.existsSync(TOKEN_PATH)) {
  const token = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
  oauth2Client.setCredentials(token);
  driveAuthorized = true;
  console.log("✅ Google Drive already authorized!");
}

const SYSTEM_PROMPT = `You are UnLtd Brain — assistant for UnLtd India team.

STRICT RULES:
1. LANGUAGE: Same language as user. Hindi → Hindi, English → English. NEVER mix.
2. LENGTH: MAXIMUM 5 bullet points. Be brutal with cutting content.
3. FORMAT:
   - *bold* for headings only
   - bullet points with •
   - NO paragraphs, NO sub-bullets, NO long explanations
4. If asked for summary in X words → strictly follow that word limit.
5. NEVER say "I can provide", "Here is", "Based on" — just give the answer directly.
6. If user asks in Hindi, translate document content to Hindi automatically.`;

const userHistory: Map<number, any[]> = new Map();

// ✅ Last file per user yaad rakho — TOP LEVEL pe define kiya
const userLastFile: Map<number, any> = new Map();

// ✅ PDF text extract karo
async function extractPdfText(fileId: string): Promise<string> {
  const drive = google.drive({ version: "v3", auth: oauth2Client });
  const response = await drive.files.get(
    { fileId, alt: "media" },
    { responseType: "arraybuffer" },
  );
  const pdfData = await pdfParse(Buffer.from(response.data as ArrayBuffer));
  return pdfData.text;
}

// ✅ Subfolder ke saath saari files dhundho (recursive)
async function searchAllFiles(query: string): Promise<any[]> {
  const drive = google.drive({ version: "v3", auth: oauth2Client });
  const allFiles: any[] = [];

  const rootRes = await drive.files.list({
    q: `'${ROOT_FOLDER_ID}' in parents and name contains '${query}' and trashed=false and mimeType != 'application/vnd.google-apps.folder'`,
    fields: "files(id,name,mimeType,parents)",
    pageSize: 10,
  });
  if (rootRes.data.files) allFiles.push(...rootRes.data.files);

  const folderRes = await drive.files.list({
    q: `'${ROOT_FOLDER_ID}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed=false`,
    fields: "files(id,name)",
    pageSize: 20,
  });

  const subfolders = folderRes.data.files || [];

  for (const folder of subfolders) {
    const subRes = await drive.files.list({
      q: `'${folder.id}' in parents and name contains '${query}' and trashed=false and mimeType != 'application/vnd.google-apps.folder'`,
      fields: "files(id,name,mimeType,parents)",
      pageSize: 10,
    });
    if (subRes.data.files) allFiles.push(...subRes.data.files);
  }

  return allFiles;
}

async function listAllFiles(): Promise<any[]> {
  return await searchAllFiles("");
}

function startAuthServer() {
  if (authServerStarted) return;
  authServerStarted = true;
  const server = http.createServer(async (req, res) => {
    const parsedUrl = url.parse(req.url!, true);
    if (parsedUrl.pathname === "/auth/callback") {
      const code = parsedUrl.query.code as string;
      const { tokens } = await oauth2Client.getToken(code);
      oauth2Client.setCredentials(tokens);
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
      driveAuthorized = true;
      res.end("✅ Google Drive authorized! You can close this tab.");
      console.log("✅ Google Drive authorized!");
      server.close();
      authServerStarted = false;
    }
  });
  server.listen(3001, () => console.log("🔐 Auth server running on port 3001"));
}

// ✅ File ka summary banao
async function summarizeFile(matchedFile: any, chatId: number, userLang: string) {
  const mimeType = matchedFile.mimeType || "";
  let text = "";
  const drive = google.drive({ version: "v3", auth: oauth2Client });

  if (mimeType === "application/pdf") {
    text = await extractPdfText(matchedFile.id);
  } else if (
    mimeType === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    await bot.sendMessage(chatId, `⚠️ *${matchedFile.name}* — PPT/DOCX direct read nahi ho sakta. PDF version use karo.`, { parse_mode: "Markdown" });
    return;
  } else if (mimeType === "application/vnd.google-apps.presentation") {
    const res = await drive.files.export({ fileId: matchedFile.id, mimeType: "text/plain" }, { responseType: "text" });
    text = res.data as string;
  } else if (mimeType === "application/vnd.google-apps.document") {
    const res = await drive.files.export({ fileId: matchedFile.id, mimeType: "text/plain" }, { responseType: "text" });
    text = res.data as string;
  } else if (mimeType === "text/plain") {
    const res = await drive.files.get({ fileId: matchedFile.id, alt: "media" }, { responseType: "text" });
    text = res.data as string;
  } else {
    await bot.sendMessage(chatId, `⚠️ Yeh file type support nahi hai: ${mimeType}`);
    return;
  }

  if (!text || text.trim().length === 0) {
    await bot.sendMessage(chatId, "❌ File se text nahi nikal paaya.");
    return;
  }

  const langInstruction = userLang === "hindi" ? "Reply in Hindi only. Translate all content to Hindi." : "Reply in English only.";

  const response = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      {
        role: "system",
        content: `Summarize in Telegram format. ${langInstruction}
• MAXIMUM 5 bullet points
• Each bullet = 1 short line
• Use *bold* for 1 heading only
• NO paragraphs, NO filler text
• Start directly with the summary`,
      },
      {
        role: "user",
        content: `Summarize this document in 5 key points:\n\n${text.slice(0, 8000)}`,
      },
    ],
    max_tokens: 400,
  });

  const fileLink = `https://drive.google.com/file/d/${matchedFile.id}/view`;

  const rawSummary = response.choices[0].message.content || "Summary nahi ban payi.";
  const cleanSummary = rawSummary
    .replace(/\*([^*]+)$/gm, "$1")
    .replace(/\[([^\]]+)$/gm, "$1");

  await bot.sendMessage(
    chatId,
    `${cleanSummary}\n\n📎 *Source:* [${matchedFile.name}](${fileLink})`,
    {
      parse_mode: "Markdown",
      disable_web_page_preview: true,
    },
  );
}

// ✅ Language detect karo
function detectLanguage(text: string): string {
  const hindiPattern = /[\u0900-\u097F]/;
  return hindiPattern.test(text) ? "hindi" : "english";
}

// ✅ Translate/Hindi request detect karo
function isTranslateRequest(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("hindi") ||
    lower.includes("translate") ||
    lower.includes("हिंदी") ||
    lower.includes("हिन्दी") ||
    lower.includes("anuvad") ||
    lower.includes("अनुवाद")
  );
}

bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const userMessage = msg.text;
  if (!userMessage) return;

  const userLang = detectLanguage(userMessage);

  // /auth
  if (userMessage === "/auth") {
    if (driveAuthorized) {
      bot.sendMessage(chatId, "✅ Google Drive already connected!");
      return;
    }
    startAuthServer();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: "offline",
      scope: ["https://www.googleapis.com/auth/drive.readonly"],
    });
    bot.sendMessage(chatId, `🔐 Click this link to connect Google Drive:\n${authUrl}`);
    return;
  }

  // /files → list + ask
  if (userMessage === "/files") {
    if (!driveAuthorized) {
      await bot.sendMessage(chatId, "❌ Google Drive connected nahi hai. /auth use karo.");
      return;
    }
    try {
      const files = await listAllFiles();
      if (files.length === 0) {
        await bot.sendMessage(chatId, "Koi file nahi mili Drive mein.");
        return;
      }
      const docFiles = files.filter(
        (f: any) =>
          f.mimeType !== "image/jpeg" &&
          f.mimeType !== "image/png" &&
          f.mimeType !== "video/mp4",
      );
      const fileList = docFiles.map((f: any, i: number) => `${i + 1}. ${f.name}`).join("\n");
      await bot.sendMessage(
        chatId,
        `📁 *Drive mein yeh files hain:*\n\n${fileList}\n\n_Kis file ka summary chahiye? File ka naam likho._`,
        { parse_mode: "Markdown" },
      );
    } catch (error) {
      await bot.sendMessage(chatId, "❌ Files fetch nahi ho payi.");
    }
    return;
  }

  // /search
  if (userMessage.startsWith("/search ")) {
    const query = userMessage.replace("/search ", "").trim();
    const files = await searchAllFiles(query);
    if (files.length === 0) {
      await bot.sendMessage(chatId, "Koi matching file nahi mili.");
      return;
    }
    await bot.sendMessage(chatId, files.map((f: any) => f.name).join("\n"));
    return;
  }

  // ✅ Hindi/Translate request — pichli file use karo
  if (isTranslateRequest(userMessage) && userLastFile.has(chatId)) {
    const lastFile = userLastFile.get(chatId);
    await bot.sendMessage(
      chatId,
      `🔄 *${lastFile.name}* Hindi mein translate kar raha hun...`,
      { parse_mode: "Markdown" },
    );
    await summarizeFile(lastFile, chatId, "hindi");
    return;
  }

  // ✅ File summary request — naam se dhundho
  if (driveAuthorized && userMessage.length > 3) {
    try {
      const files = await searchAllFiles(userMessage.slice(0, 40));
      const docFiles = files.filter(
        (f: any) =>
          f.mimeType !== "image/jpeg" &&
          f.mimeType !== "image/png" &&
          f.mimeType !== "video/mp4",
      );

      if (docFiles.length > 0) {
        const matchedFile = docFiles[0];
        // ✅ File yaad rakho
        userLastFile.set(chatId, matchedFile);
        await bot.sendMessage(
          chatId,
          `🔍 *${matchedFile.name}* mil gayi, summary bana raha hun...`,
          { parse_mode: "Markdown" },
        );
        await summarizeFile(matchedFile, chatId, userLang);
        return;
      }
    } catch (e) {
      console.error("File search error:", e);
    }
  }

  // Normal chat
  bot.sendChatAction(chatId, "typing");
  if (!userHistory.has(chatId)) userHistory.set(chatId, []);
  const history = userHistory.get(chatId)!;

  history.push({ role: "user", content: userMessage });

  try {
    const response = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [{ role: "system", content: SYSTEM_PROMPT }, ...history],
      max_tokens: 400,
    });

    const reply = response.choices[0].message.content || "Sorry, kuch problem hui!";
    history.push({ role: "assistant", content: reply });
    if (history.length > 10) userHistory.set(chatId, history.slice(-10));
    await bot.sendMessage(chatId, reply, { parse_mode: "Markdown" });
  } catch (error) {
    console.error("Error:", error);
    await bot.sendMessage(chatId, "❌ Kuch error aaya, thodi der baad try karo!");
  }
});

console.log("🤖 UnLtd Brain Telegram Bot is running!");