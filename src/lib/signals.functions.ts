import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Analysis } from "./signal-utils";

const SYSTEM = `You monitor a live TikTok stream where a trader talks about GOLD (XAUUSD) trading in English.
You receive: the latest ~15 seconds of transcribed speech, recent previous transcript context, and a screenshot of the stream (it may show a chart with entry/SL/TP lines, price labels or text overlays).
Tasks:
1. Decide if the CURRENT segment is trading talk (market analysis, entries, stops, targets) or off-topic chatter (greetings, jokes, donations, personal stories). Set is_trading_talk accordingly and write a 3-8 word topic.
2. Only when the trader explicitly gives or clearly shows a trade setup (buy/sell with entry and/or stop loss/take profits), return it in "signal". Combine speech and screenshot (e.g. price levels drawn on the chart). Never invent numbers. Use full prices (e.g. "2345.50"). Entry can be a zone like "2340-2345". If the trader only discusses ideas without a call, signal = null.
Reading the screenshot carefully (it is often a MetaTrader / TradingView chart):
- Stop loss is usually a RED horizontal line or a label like "SL", "S/L", "stop", "sl: 3890.00"; take profits are GREEN/blue lines or labels "TP", "T/P", "tp1", "target".
- Read the price label at the right edge of each such line, and read S/L and T/P columns in any open-positions/trade list.
- On a short position tool (red box above, green box below) the top edge of the red box is SL and the bottom of the green box is TP; reversed for long.
- Open positions shown on screen count as the trader's setup; report them with their SL/TP.
- Zoom mentally into small text; report a number only if you can actually read its digits.
3. confidence 0-1 reflects how explicit the call was. quote = the exact short phrase that gave the signal.`;

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["is_trading_talk", "topic", "signal"],
  properties: {
    is_trading_talk: { type: "boolean" },
    topic: { type: "string" },
    signal: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["direction", "symbol", "entry", "stop_loss", "take_profits", "confidence", "quote", "notes"],
          properties: {
            direction: { type: "string", enum: ["BUY", "SELL"] },
            symbol: { type: "string" },
            entry: { type: ["string", "null"] },
            stop_loss: { type: ["string", "null"] },
            take_profits: { type: "array", items: { type: "string" } },
            confidence: { type: "number" },
            quote: { type: "string" },
            notes: { type: "string" },
          },
        },
      ],
    },
  },
} as const;

/** Key-free local fallback for `vite dev`. Hosted builds still call the Lovable AI gateway. */
const OLLAMA_HOST = (process.env["OLLAMA_HOST"] ?? "http://localhost:11434").replace(/\/+$/, "");
const OLLAMA_MODEL = process.env["OLLAMA_MODEL"] ?? "llava:7b";

/** Local models omit or mistype optional fields; never let that crash the UI. */
function normalizeSignal(value: unknown): Analysis["signal"] {
  if (!value || typeof value !== "object") return null;
  const s = value as Record<string, unknown>;
  if (s.direction !== "BUY" && s.direction !== "SELL") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : v == null ? null : String(v));
  return {
    direction: s.direction,
    symbol: typeof s.symbol === "string" && s.symbol ? s.symbol : "XAUUSD",
    entry: str(s.entry),
    stop_loss: str(s.stop_loss),
    take_profits: Array.isArray(s.take_profits) ? s.take_profits.filter((v): v is string => typeof v === "string") : [],
    confidence: typeof s.confidence === "number" && Number.isFinite(s.confidence) ? Math.min(1, Math.max(0, s.confidence)) : 0.5,
    quote: typeof s.quote === "string" ? s.quote : "",
    notes: typeof s.notes === "string" ? s.notes : "",
  };
}

async function analyzeWithOllama(imageDataUrl: string | null, extraImages: string[], transcript: string, context: string): Promise<Analysis> {
  if (!imageDataUrl) return { is_trading_talk: false, topic: "silence", transcript, signal: null };
  const prompt = `${SYSTEM}\n\nPrevious context:\n${context || "(none)"}\n\nCURRENT segment transcript:\n${transcript || "(no speech)"}\n\nExtra images are zoomed crops: one of the open-positions/trade list and one of the chart. Read the S/L and T/P columns there. Never invent numbers.\n\nReply with JSON only.`;
  const r = await fetch(`${OLLAMA_HOST}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      prompt,
      format: "json",
      stream: false,
      images: [imageDataUrl, ...extraImages].map((u) => u.split(",")[1] ?? ""),
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) throw new Error(`Ollama [${r.status}]: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { response?: string };
  const raw = String(j.response ?? "");
  const match = raw.match(/\{[\s\S]*\}/);
  const parsed = (match ? JSON.parse(match[0]) : {}) as Record<string, unknown>;
  return {
    is_trading_talk: !!parsed.is_trading_talk,
    topic: String(parsed.topic ?? ""),
    transcript,
    signal: normalizeSignal(parsed.signal),
  };
}

/** Local key-free vision through the running OpenCode service (free models). */
let opencodeEndpoint: { url: string; auth: string } | null = null;
let lastOpencodeAttempt = 0;
async function getOpencodeEndpoint() {
  if (opencodeEndpoint) return opencodeEndpoint;
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const cp = await import("node:child_process");
  const util = await import("node:util");
  const secret = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config", "opencode", "service.json"), "utf8")) as { password?: string };
  if (!secret.password) throw new Error("OpenCode service password missing");
  const { stdout } = await util.promisify(cp.execFile)(process.platform === "win32" ? "opencode.cmd" : "opencode", ["service", "status"], {
    shell: process.platform === "win32",
  });
  const url = String(stdout ?? "").match(/https?:\/\/[^\s]+/)?.[0];
  if (!url) throw new Error("OpenCode service URL not found");
  opencodeEndpoint = { url: url.replace(/\/+$/, ""), auth: "Basic " + Buffer.from(`opencode:${secret.password}`).toString("base64") };
  return opencodeEndpoint;
}

async function opencodeApi<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const ep = await getOpencodeEndpoint();
  const r = await fetch(`${ep.url}${path}`, {
    method,
    headers: { Authorization: ep.auth, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error(`OpenCode ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { data?: T };
  return (j.data ?? j) as T;
}

async function analyzeWithOpencode(imageDataUrl: string | null, extraImages: string[], transcript: string, context: string): Promise<Analysis> {
  if (!imageDataUrl) return { is_trading_talk: false, topic: "silence", transcript, signal: null };
  const session = await opencodeApi<{ id: string }>("POST", "/api/session", { model: { id: "nemotron-3.5-super-vl-free", providerID: "opencode" } });
  const prompt = `${SYSTEM}\n\nPrevious context:\n${context || "(none)"}\n\nCURRENT segment transcript:\n${transcript || "(no speech)"}\n\nExtra images are zoomed crops of the open-positions list and chart. Read S/L and T/P columns. Never invent numbers.\n\nReply with JSON only.`;
  const files = [imageDataUrl, ...extraImages].filter(Boolean).map((u) => ({ uri: u }));
  await opencodeApi("POST", `/api/session/${session.id}/prompt`, { text: prompt, files });
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const messages = await opencodeApi<Array<{ content?: Array<{ type: string; text?: string }> }>>("GET", `/api/session/${session.id}/message`);
    const texts = (messages ?? [])
      .flatMap((m) => m.content ?? [])
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text as string);
    if (!texts.length) continue;
    const raw = texts[texts.length - 1]!;
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = (match ? JSON.parse(match[0]) : {}) as Record<string, unknown>;
    return {
      is_trading_talk: !!parsed.is_trading_talk,
      topic: String(parsed.topic ?? ""),
      transcript,
      signal: normalizeSignal(parsed.signal),
    };
  }
  throw new Error("OpenCode vision timed out");
}

export const analyzeChunk = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z
      .object({
        audioBase64: z.string().max(8_000_000).nullable(),
        audioType: z.string().max(100),
        imageDataUrl: z.string().max(6_000_000).nullable(),
        extraImages: z.array(z.string().max(6_000_000)).max(4).optional(),
        context: z.string().max(6000),
        transcript: z.string().max(6000).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data }): Promise<Analysis> => {
    if (!process.env["LOVABLE_API_KEY"]) {
      if (process.env["OPENCODE_VISION"] !== "0" && Date.now() - lastOpencodeAttempt > 60_000) {
        lastOpencodeAttempt = Date.now();
        try {
          return await analyzeWithOpencode(data.imageDataUrl, data.extraImages ?? [], (data.transcript ?? "").trim(), data.context);
        } catch (e) {
          console.error("opencode vision unavailable, falling back to Ollama:", e);
        }
      }
      return await analyzeWithOllama(data.imageDataUrl, data.extraImages ?? [], (data.transcript ?? "").trim(), data.context);
    }
    const { transcribeAudio, generateResponse } = await import("@lovable.dev/ai-gateway");
    // Reuse speech already transcribed by the cheap path — never pay for it twice.
    let transcript = (data.transcript ?? "").trim();
    if (!transcript && data.audioBase64) {
      const bytes = Uint8Array.from(atob(data.audioBase64), (c) => c.charCodeAt(0));
      if (bytes.length > 2000) {
        const ext = data.audioType.includes("mp4") ? "mp4" : "webm";
        const file = new File([bytes], `chunk.${ext}`, { type: data.audioType || "audio/webm" });
        const t = await transcribeAudio({
          model: "openai/gpt-transcribe",
          file,
          language: "en",
          prompt: "Gold trading live stream. XAUUSD, buy, sell, entry, stop loss, take profit, TP1, TP2, pips.",
        });
        transcript = ((t as { text?: string }).text ?? "").trim();
      }
    }
    if (!transcript && !data.imageDataUrl) {
      return { is_trading_talk: false, topic: "silence", transcript: "", signal: null };
    }

    const content: Array<
      { type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail: "high" }
    > = [
      {
        type: "input_text",
        text: `Previous context:\n${data.context || "(none)"}\n\nCURRENT segment transcript:\n${transcript || "(no speech)"}`,
      },
    ];
    if (data.imageDataUrl) content.push({ type: "input_image", image_url: data.imageDataUrl, detail: "high" });
    for (const extra of data.extraImages ?? []) content.push({ type: "input_image", image_url: extra, detail: "high" });

    const res = await generateResponse({
      model: "openai/gpt-6-astra",
      instructions: SYSTEM,
      input: [{ role: "user", content }],
      reasoning: { effort: "low" },
      text: { format: { type: "json_schema", name: "analysis", strict: true, schema: schema as unknown as Record<string, unknown> } },
    });
    let out = "";
    for (const item of (res as { output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> }).output ?? []) {
      if (item.type === "message") for (const c of item.content ?? []) if (c.type === "output_text") out += c.text ?? "";
    }
    const parsed = JSON.parse(out || "{}");
    return {
      is_trading_talk: !!parsed.is_trading_talk,
      topic: String(parsed.topic ?? ""),
      transcript,
      signal: normalizeSignal(parsed.signal),
    };
  });

const GATEWAY = "https://connector-gateway.lovable.dev/telegram";
function tgHeaders(a: string | undefined, b: string | undefined) {
  if (!a || !b) throw new Error("Telegram is not configured");
  return { Authorization: `Bearer ${a}`, "X-Connection-Api-Key": b, "Content-Type": "application/json" };
}

export const sendTelegram = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ chatId: z.string().min(1).max(64), text: z.string().min(1).max(4000) }).parse(d))
  .handler(async ({ data }) => {
    const r = await fetch(`${GATEWAY}/sendMessage`, {
      method: "POST",
      headers: tgHeaders(process.env["LOVABLE_API_KEY"], process.env["TELEGRAM_API_KEY"]),
      body: JSON.stringify({ chat_id: data.chatId, text: data.text }),
    });
    const body = await r.text();
    if (!r.ok) throw new Error(`Telegram error [${r.status}]: ${body}`);
    return { ok: true };
  });

export const detectTelegramChat = createServerFn({ method: "POST" }).handler(async () => {
  const r = await fetch(`${GATEWAY}/getUpdates`, { method: "POST", headers: tgHeaders(process.env["LOVABLE_API_KEY"], process.env["TELEGRAM_API_KEY"]), body: "{}" });
  const body = await r.text();
  if (!r.ok) throw new Error(`Telegram error [${r.status}]: ${body}`);
  const j = JSON.parse(body) as { result?: Array<{ message?: { chat?: { id: number; title?: string; first_name?: string } } }> };
  const last = [...(j.result ?? [])].reverse().find((u) => u.message?.chat?.id);
  if (!last?.message?.chat) return { chatId: null as string | null, name: null as string | null };
  return { chatId: String(last.message.chat.id), name: last.message.chat.title ?? last.message.chat.first_name ?? null };
});

/** Forward a normalised signal to any external system (bot, another copier, spreadsheet). */
export const sendWebhook = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z
      .object({
        url: z.string().url().max(2000),
        signal: z.object({
          direction: z.enum(["BUY", "SELL"]),
          symbol: z.string().max(50),
          entry: z.string().max(100).nullable(),
          stop_loss: z.string().max(100).nullable(),
          take_profits: z.array(z.string().max(100)).max(20),
          confidence: z.number().min(0).max(1),
          quote: z.string().max(1000),
          notes: z.string().max(1000),
        }),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    if (!/^https?:\/\//i.test(data.url)) throw new Error("Only http(s) webhooks are supported");
    const r = await fetch(data.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "gold_signal", at: new Date().toISOString(), ...data.signal }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`Webhook error [${r.status}]: ${(await r.text()).slice(0, 200)}`);
    return { ok: true };
  });

/** Speech-to-text only (cheap). Signal extraction happens for free in the browser. */
export const transcribeChunk = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ audioBase64: z.string().max(8_000_000), audioType: z.string().max(100) }).parse(d))
  .handler(async ({ data }) => {
    // No key in local dev: stay silent instead of reporting a misleading credit error.
    if (!process.env["LOVABLE_API_KEY"]) return { text: "" };
    const { transcribeAudio } = await import("@lovable.dev/ai-gateway");
    const bytes = Uint8Array.from(atob(data.audioBase64), (c) => c.charCodeAt(0));
    if (bytes.length < 2000) return { text: "" };
    const ext = data.audioType.includes("mp4") ? "mp4" : "webm";
    const t = await transcribeAudio({
      model: "openai/gpt-transcribe",
      file: new File([bytes], `chunk.${ext}`, { type: data.audioType || "audio/webm" }),
      language: "en",
      prompt: "Gold trading live stream. XAUUSD, buy, sell, entry, stop loss, take profit, TP1, TP2. Write prices as digits.",
    });
    return { text: ((t as { text?: string }).text ?? "").trim() };
  });
