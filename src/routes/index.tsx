import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { transcribeChunk, analyzeChunk, sendTelegram, detectTelegramChat, sendWebhook } from "@/lib/signals.functions";
import { formatSignalText, isActionable, isDuplicateSignal, mergeSignals, parseSignalText, parseSignals, priceInRange, extractPrices, dominantPrice, looksLikeTradingTalk, mergeSighting, rowCount, type Analysis, type PendingSighting, type Signal } from "@/lib/signal-utils";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { getUserId, loadCloudState, saveCloudSettings, saveCloudSources, saveCloudDestinations, saveCloudSignal, removeCloudSignal, type SavedSignal } from "@/lib/copier-store";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Gold Signal Copier — AI for TikTok gold lives" },
      { name: "description", content: "Paste a TikTok gold trading live. AI listens and watches, ignores chatter, and extracts entry, stop loss and take profits." },
      { property: "og:title", content: "Gold Signal Copier — AI for TikTok gold lives" },
      { property: "og:description", content: "AI listens to and watches gold trading lives and copies the signals." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

const CHUNK_MS = 10000;
const SIGNALS_STORAGE_KEY = "gold-signal-copier.signals.v1";

type Source = { id: string; url: string };
type Log = { id: number; at: number; trading: boolean; topic: string; transcript: string; source: string };

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isSavedSignal(value: unknown): value is SavedSignal {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.created_at === "string" &&
    (row.direction === "BUY" || row.direction === "SELL") &&
    typeof row.symbol === "string" &&
    isNullableString(row.source_url) &&
    isNullableString(row.entry) &&
    isNullableString(row.stop_loss) &&
    Array.isArray(row.take_profits) &&
    row.take_profits.every((takeProfit) => typeof takeProfit === "string") &&
    (row.confidence === null || typeof row.confidence === "number") &&
    isNullableString(row.quote) &&
    isNullableString(row.notes)
  );
}

function readSavedSignals(): SavedSignal[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SIGNALS_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isSavedSignal).slice(0, 100) : [];
  } catch {
    return [];
  }
}

function toBase64(buf: ArrayBuffer) {
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Theme-aware OCR prep. Dark terminals are inverted so text becomes dark on
 * white; light charts keep their dark text and use the min channel, so red /
 * green / yellow labels survive as black instead of washing out. The caller can
 * force a polarity for the fallback pass on mixed light/dark layouts.
 */
function prepForOcr(g: CanvasRenderingContext2D, w: number, h: number, invert?: boolean) {
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  let invertNow = invert;
  if (invertNow === undefined) {
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += Math.max(d[i]!, d[i + 1]!, d[i + 2]!);
    invertNow = sum / (d.length / 4) < 128;
  }
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i]!, gg = d[i + 1]!, b = d[i + 2]!;
    const v = invertNow ? 255 - Math.max(r, gg, b) : Math.min(r, gg, b);
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  g.putImageData(img, 0, 0);
}

/** Polarity the frame would use on its own, so the fallback can use the opposite. */
function frameIsDark(c: HTMLCanvasElement) {
  const g = c.getContext("2d")!;
  const img = g.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += Math.max(d[i]!, d[i + 1]!, d[i + 2]!);
  return sum / (d.length / 4) < 128;
}

/** Small copy used for the opposite-polarity fallback pass (cheap memory). */
function cloneScaled(c: HTMLCanvasElement, maxWidth: number) {
  const scale = Math.min(1, maxWidth / c.width);
  const cc = document.createElement("canvas");
  cc.width = Math.max(1, Math.round(c.width * scale));
  cc.height = Math.max(1, Math.round(c.height * scale));
  const g = cc.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(c, 0, 0, cc.width, cc.height);
  return cc;
}

/** Right-hand price axis: layout-independent proof of the instrument's price range. */
function axisStrip(c: HTMLCanvasElement) {
  const w = Math.max(1, Math.round(c.width * 0.22));
  const cc = document.createElement("canvas");
  cc.width = w;
  cc.height = c.height;
  cc.getContext("2d")!.drawImage(c, c.width - w, 0, w, c.height, 0, 0, w, c.height);
  return cc;
}

/** Zoomed crops of the regions that actually carry prices: open-positions list and chart panel. */
function priceCrops(c: HTMLCanvasElement): { urls: string[]; canvases: HTMLCanvasElement[] } {
  const regions = [
    { x: 0, y: 0.55, w: 1, h: 0.45 },
    { x: 0.6, y: 0, w: 0.4, h: 0.65 },
  ];
  const canvases = regions.map((r) => {
    const cc = document.createElement("canvas");
    cc.width = Math.min(2400, Math.round(c.width * r.w * 3));
    cc.height = Math.min(2400, Math.round(c.height * r.h * 3));
    const g = cc.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(
      c,
      Math.round(c.width * r.x), Math.round(c.height * r.y), Math.round(c.width * r.w), Math.round(c.height * r.h),
      0, 0, cc.width, cc.height,
    );
    return cc;
  });
  return { urls: canvases.map((cc) => cc.toDataURL("image/jpeg", 0.85)), canvases };
}

/** One shared OCR worker for every live source. */
let ocrWorkerPromise: Promise<import("tesseract.js").Worker> | null = null;
function getOcrWorker() {
  if (!ocrWorkerPromise)
    ocrWorkerPromise = import("tesseract.js")
      .then((m) => {
        const mod = m as unknown as { createWorker?: typeof m.createWorker; default?: { createWorker: typeof m.createWorker } };
        return (mod.createWorker ?? mod.default!.createWorker)("eng");
      })
      .catch((e) => {
        ocrWorkerPromise = null;
        throw e;
      });
  return ocrWorkerPromise;
}

/** Separate worker restricted to price-axis digits — a whitelist makes axis reads far cleaner. */
let axisWorkerPromise: Promise<import("tesseract.js").Worker> | null = null;
function getAxisOcrWorker() {
  if (!axisWorkerPromise)
    axisWorkerPromise = import("tesseract.js")
      .then(async (m) => {
        const mod = m as unknown as { createWorker?: typeof m.createWorker; default?: { createWorker: typeof m.createWorker } };
        const w = await (mod.createWorker ?? mod.default!.createWorker)("eng");
        await w.setParameters({
          tessedit_char_whitelist: "0123456789.,",
          tessedit_pageseg_mode: "11",
          preserve_interword_spaces: "1",
        } as unknown as Parameters<typeof w.setParameters>[0]);
        return w;
      })
      .catch((e) => {
        axisWorkerPromise = null;
        throw e;
      });
  return axisWorkerPromise;
}

function visionLogText(a: Analysis) {
  const s = a.signal;
  if (!isActionable(s)) return a.topic || "No setup visible in this frame";
  return `🤖 ${s.symbol} ${s.direction} · Entry ${s.entry ?? "—"} · SL ${s.stop_loss ?? "—"} · TP ${s.take_profits.join(" / ") || "—"}${s.quote ? `\n“${s.quote}”` : ""}`;
}

function Index() {
  const [url, setUrl] = useState("");
  const [sources, setSources] = useState<Source[]>([]);
  const [running, setRunning] = useState<Record<string, boolean>>({});
  const [logs, setLogs] = useState<Log[]>([]);
  const [signals, setSignals] = useState<SavedSignal[]>([]);
  const [voice, setVoice] = useState(true);
  const [vision, setVision] = useState(true);
  const [tgOn, setTgOn] = useState(false);
  const [chats, setChats] = useState<string[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [webhooks, setWebhooks] = useState<string[]>([]);
  const [webhookInput, setWebhookInput] = useState("");
  const [onlyTrading, setOnlyTrading] = useState(false);
  const [synced, setSynced] = useState(false);

  const signalsRef = useRef<SavedSignal[]>([]);
  const recentRef = useRef<{ signal: Signal; at: number }[]>([]);
  const uidRef = useRef<string | null>(null);
  const settingsRef = useRef({ voice, tgOn, chats, webhooks });
  settingsRef.current = { voice, tgOn, chats, webhooks };

  useEffect(() => {
    setVoice(localStorage.getItem("voice") !== "0");
    setVision(localStorage.getItem("vision") !== "0");
    setTgOn(localStorage.getItem("tgOn") === "1");
    try {
      const saved: unknown = JSON.parse(localStorage.getItem("chats") ?? "[]");
      const legacy = localStorage.getItem("chatId");
      setChats(Array.isArray(saved) ? saved.filter((c): c is string => typeof c === "string") : legacy ? [legacy] : []);
    } catch {
      setChats([]);
    }
    try {
      const saved: unknown = JSON.parse(localStorage.getItem("webhooks") ?? "[]");
      setWebhooks(Array.isArray(saved) ? saved.filter((w): w is string => typeof w === "string") : []);
    } catch {
      setWebhooks([]);
    }
    const saved = readSavedSignals();
    signalsRef.current = saved;
    setSignals(saved);
  }, []);

  // Cloud is optional: without tables or without sign-in, localStorage keeps working.
  useEffect(() => {
    let active = true;
    const hydrate = async (uid: string | null) => {
      uidRef.current = uid;
      setSynced(false);
      if (!uid || !active) return;
      const state = await loadCloudState();
      if (!state || !active) return;
      setVoice(state.settings.voice);
      setVision(state.settings.vision);
      setTgOn(state.settings.telegram_enabled);
      setChats(state.chats);
      setWebhooks(state.webhooks);
      setSources(state.sources);
      signalsRef.current = state.signals;
      setSignals(state.signals);
      setSynced(true);
    };
    void getUserId().then(hydrate);
    const { data } = supabase.auth.onAuthStateChange((_event, session) => void hydrate(session?.user?.id ?? null));
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (uidRef.current) void saveCloudSettings(uidRef.current, { voice, vision, telegram_enabled: tgOn });
  }, [voice, vision, tgOn]);
  useEffect(() => {
    if (uidRef.current) void saveCloudSources(uidRef.current, sources);
  }, [sources]);
  useEffect(() => {
    if (uidRef.current) void saveCloudDestinations(uidRef.current, chats, webhooks);
  }, [chats, webhooks]);

  useEffect(() => {
    localStorage.setItem("voice", voice ? "1" : "0");
    localStorage.setItem("vision", vision ? "1" : "0");
    localStorage.setItem("tgOn", tgOn ? "1" : "0");
    localStorage.setItem("chats", JSON.stringify(chats));
    localStorage.setItem("webhooks", JSON.stringify(webhooks));
  }, [voice, vision, tgOn, chats, webhooks]);

  const addLog = useCallback((log: Log) => setLogs((l) => [log, ...l].slice(0, 120)), []);

  const saveSignals = useCallback((next: SavedSignal[]) => {
    signalsRef.current = next;
    setSignals(next);
    try {
      localStorage.setItem(SIGNALS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      toast.error("Signal history could not be saved on this device");
    }
  }, []);

  /** Central router: deduplicates across ALL lives and fans every signal out to every destination. */
  const handleSignal = useCallback(
    async (s: Signal, sourceUrl: string | null) => {
      const now = Date.now();
      if (isDuplicateSignal(s, recentRef.current, now)) return;
      recentRef.current = [...recentRef.current.slice(-19), { signal: s, at: now }];
      const { voice, tgOn, chats, webhooks } = settingsRef.current;
      const savedSignal: SavedSignal = {
        id: crypto.randomUUID(),
        created_at: new Date(now).toISOString(),
        source_url: sourceUrl,
        direction: s.direction,
        symbol: s.symbol || "XAUUSD",
        entry: s.entry,
        stop_loss: s.stop_loss,
        take_profits: [...s.take_profits],
        confidence: s.confidence,
        quote: s.quote,
        notes: s.notes,
      };
      saveSignals([savedSignal, ...signalsRef.current].slice(0, 100));
      if (uidRef.current) void saveCloudSignal(uidRef.current, savedSignal);
      toast.success(`${s.direction} ${s.symbol} @ ${s.entry ?? "—"}`, { description: `SL ${s.stop_loss ?? "—"} · TP ${s.take_profits.join(" / ") || "—"}` });
      if (voice && "speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(
          `New gold signal. ${s.direction}. Entry ${s.entry ?? "not given"}. Stop loss ${s.stop_loss ?? "not given"}. ${s.take_profits.map((t, i) => `Take profit ${i + 1}, ${t}.`).join(" ")}`,
        );
        u.lang = "en-US";
        speechSynthesis.speak(u);
      }
      const deliveries = (tgOn ? chats : []).map(async (chatId) => {
          try {
            await sendTelegram({ data: { chatId, text: formatSignalText(s) } });
          } catch (e) {
            toast.error(`Telegram ${chatId}: ${String((e as Error)?.message ?? e)}`);
          }
        });
      for (const hook of webhooks)
        deliveries.push(
          sendWebhook({ data: { url: hook, signal: s } }).catch((e) => toast.error(`Webhook ${hook.slice(0, 40)}: ${String((e as Error)?.message ?? e)}`)),
        );
      await Promise.all(deliveries);
    },
    [saveSignals],
  );

  const addSource = () => {
    if (!/^https:\/\/(www\.|vm\.|m\.)?tiktok\.com\//.test(url)) {
      toast.error("Paste a TikTok live link");
      return;
    }
    window.open(url, "_blank", "noopener");
    setSources((prev) => [...prev, { id: crypto.randomUUID(), url }]);
    setUrl("");
  };

  const removeSource = useCallback((id: string) => setSources((prev) => prev.filter((s) => s.id !== id)), []);
  const onRunningChange = useCallback((id: string, isRunning: boolean) => setRunning((r) => ({ ...r, [id]: isRunning })), []);
  const disableVision = useCallback(() => setVision(false), []);

  const addChat = () => {
    const id = chatInput.trim();
    if (!/^-?\d{5,}$/.test(id)) {
      toast.error("Enter a numeric Telegram chat ID");
      return;
    }
    if (chats.includes(id)) {
      toast.error("That chat is already in the list");
      return;
    }
    setChats((prev) => [...prev, id]);
    setChatInput("");
  };

  const addWebhook = () => {
    const hook = webhookInput.trim();
    let parsed: URL;
    try {
      parsed = new URL(hook);
    } catch {
      toast.error("Enter a valid http(s) URL");
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      toast.error("Only http(s) webhooks are supported");
      return;
    }
    if (webhooks.includes(hook)) {
      toast.error("That webhook is already in the list");
      return;
    }
    setWebhooks((prev) => [...prev, hook]);
    setWebhookInput("");
  };

  const detectChat = async () => {
    try {
      const r = await detectTelegramChat();
      if (r.chatId) {
        setChats((prev) => (prev.includes(r.chatId!) ? prev : [...prev, r.chatId!]));
        toast.success(`Found chat ${r.name ?? r.chatId}`);
      } else toast.error("Send any message to your bot first, then try again");
    } catch (e) {
      toast.error(String((e as Error).message));
    }
  };

  const testChats = async () => {
    const results = await Promise.allSettled(chats.map((chatId) => sendTelegram({ data: { chatId, text: "✅ Gold Signal Copier connected" } })));
    if (results.every((r) => r.status === "fulfilled")) toast.success(`Test sent to ${chats.length} chat${chats.length === 1 ? "" : "s"}`);
    else toast.error("Some chats could not be reached");
  };

  const applyPhotoAnalysis = useCallback(
    async (a: Analysis) => {
      addLog({ id: Date.now(), at: Date.now(), trading: a.is_trading_talk, topic: "vision check", transcript: visionLogText(a), source: "photo" });
      if (isActionable(a.signal)) await handleSignal(a.signal, null);
      else toast.info(a.topic || "No setup found in the frame");
    },
    [addLog, handleSignal],
  );

  const analyzePhoto = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      if (file.size > 5_000_000) {
        toast.error("Image too large (max 5 MB)");
        return;
      }
      try {
        const imageDataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const { cropUrls, ocrText, width } = await new Promise<{ cropUrls: string[]; ocrText: string; width: number }>((resolve) => {
          const img = new Image();
          img.onload = async () => {
            if (img.naturalWidth < 600) {
              resolve({ cropUrls: [], ocrText: "", width: img.naturalWidth });
              return;
            }
            const scale = Math.min(3, 3000 / img.naturalWidth);
            const c = document.createElement("canvas");
            c.width = Math.round(img.naturalWidth * scale);
            c.height = Math.round(img.naturalHeight * scale);
            const g = c.getContext("2d")!;
            g.imageSmoothingQuality = "high";
            g.drawImage(img, 0, 0, c.width, c.height);
            const crops = priceCrops(c);
            let text = "";
            try {
              const w = await getOcrWorker();
              const parts: string[] = [];
              for (const canvas of [c, ...crops.canvases]) {
                const gg = canvas.getContext("2d")!;
                prepForOcr(gg, canvas.width, canvas.height);
                parts.push((await w.recognize(canvas)).data.text);
              }
              text = parts.join(" ");
            } catch {
              /* vision will still be tried */
            }
            resolve({ cropUrls: crops.urls, ocrText: text, width: img.naturalWidth });
          };
          img.onerror = () => resolve({ cropUrls: [], ocrText: "", width: 0 });
          img.src = imageDataUrl;
        });
        if (width < 600) {
          toast.error(`Image too small (${width}px wide). Use a full-resolution screenshot or zoom the tab before sharing.`);
          return;
        }
        // Free OCR first — local vision can invent prices, OCR reads the real numbers.
        const cheap = parseSignalText(ocrText);
        if (isActionable(cheap)) {
          const now = Date.now();
          addLog({
            id: now,
            at: now,
            trading: true,
            topic: "OCR setup",
            source: "photo",
            transcript: `👁 ${ocrText.replace(/\s+/g, " ").trim().slice(0, 600)}`,
          });
          await handleSignal(cheap, null);
          return;
        }
        const a = await analyzeChunk({ data: { audioBase64: null, audioType: "", imageDataUrl, extraImages: cropUrls, context: "" } });
        await applyPhotoAnalysis(a);
      } catch (err) {
        toast.error(String((err as Error)?.message ?? err));
      }
    },
    [addLog, applyPhotoAnalysis, handleSignal],
  );

  const del = (id: string) => {
    saveSignals(signalsRef.current.filter((signal) => signal.id !== id));
    void removeCloudSignal(id);
  };
  const shown = onlyTrading ? logs.filter((l) => l.trading) : logs;
  const liveCount = Object.values(running).filter(Boolean).length;

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 md:py-12">
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.3em] text-muted-foreground">XAUUSD · Live signal copier</p>
          <h1 className="font-display text-4xl font-extrabold md:text-6xl">
            <span className="text-gold">Gold</span> Signal Copier
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <CloudAuth />
          <div className="flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm">
            <span className={`h-2.5 w-2.5 rounded-full ${liveCount ? "animate-pulse-dot bg-success" : "bg-muted-foreground"}`} />
            {liveCount ? `Listening to ${liveCount} live${liveCount === 1 ? "" : "s"}` : "Idle"}
          </div>
        </div>
      </header>

      <section className="mb-6 rounded-2xl border border-border bg-card p-5 shadow-glow">
        <div className="flex flex-col gap-3 md:flex-row">
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.tiktok.com/@trader/live" className="h-12 font-mono" />
          <Button variant="secondary" className="h-12" onClick={addSource}>+ Add live source</Button>
        </div>
        <p className="mt-3 text-sm text-muted-foreground">Add as many lives as you want, then press <b className="text-foreground">“Share tab”</b> on each card and pick that TikTok tab with <b className="text-foreground">“Share tab audio”</b> on.</p>
        <div className="mt-4 flex flex-wrap items-center gap-6 border-t border-border pt-4 text-sm">
          <label className="flex items-center gap-2"><Switch checked={voice} onCheckedChange={setVoice} /> Voice alert</label>
          <label className="flex items-center gap-2"><Switch checked={vision} onCheckedChange={setVision} /> AI vision <span className="text-xs text-muted-foreground">(uses credits)</span></label>
          <label className="flex items-center gap-2"><Switch checked={tgOn} onCheckedChange={setTgOn} /> Telegram</label>
        </div>
        {tgOn && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
            <Input value={chatInput} onChange={(e) => setChatInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addChat()} placeholder="Telegram chat ID" className="h-9 w-48 font-mono" />
            <Button size="sm" variant="outline" onClick={addChat}>Add</Button>
            <Button size="sm" variant="ghost" onClick={detectChat}>Detect last chat</Button>
            {chats.map((c) => (
              <span key={c} className="flex items-center gap-1 rounded-full border border-border bg-secondary px-3 py-1 font-mono text-xs">
                {c}
                <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => setChats((prev) => prev.filter((x) => x !== c))}>✕</button>
              </span>
            ))}
            {chats.length > 0 && <Button size="sm" variant="ghost" onClick={testChats}>Test all</Button>}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <span className="text-xs text-muted-foreground">Webhooks (JSON POST):</span>
          <Input value={webhookInput} onChange={(e) => setWebhookInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addWebhook()} placeholder="https://…/signal" className="h-9 w-56 font-mono" />
          <Button size="sm" variant="outline" onClick={addWebhook}>Add</Button>
          {webhooks.map((w) => (
            <span key={w} className="flex max-w-full items-center gap-1 rounded-full border border-border bg-secondary px-3 py-1 font-mono text-xs">
              <span className="truncate">{w}</span>
              <button type="button" className="text-muted-foreground hover:text-destructive" onClick={() => setWebhooks((prev) => prev.filter((x) => x !== w))}>✕</button>
            </span>
          ))}
        </div>
      </section>

      <section className="mb-6">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-display text-2xl font-bold">Live sources</h2>
          <span className="font-mono text-xs text-muted-foreground">{sources.length} added</span>
        </div>
        {sources.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border p-10 text-center text-muted-foreground">No lives yet. Paste a TikTok link above to add one.</div>
        ) : (
          <div className="grid gap-6 xl:grid-cols-2">
            {sources.map((source, i) => (
              <LiveSource
                key={source.id}
                source={source}
                index={i}
                vision={vision}
                onSignal={handleSignal}
                onLog={addLog}
                onRunningChange={onRunningChange}
                onVisionDisabled={disableVision}
                onRemove={removeSource}
              />
            ))}
          </div>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-5">
        <section className="space-y-6 lg:col-span-2">
          <div className="rounded-2xl border border-border bg-card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-display text-lg font-bold">What the AI hears</h2>
              <label className="flex items-center gap-2 text-xs text-muted-foreground"><Switch checked={onlyTrading} onCheckedChange={setOnlyTrading} /> Trading only</label>
            </div>
            <ul className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
              {shown.length === 0 && <li className="text-sm text-muted-foreground">Segments appear here every 10 seconds.</li>}
              {shown.map((l) => (
                <li key={l.id} className={`animate-slide-in rounded-lg border p-3 text-sm ${l.trading ? "border-primary/50 bg-accent/40" : "border-border opacity-60"}`}>
                  <div className="mb-1 flex justify-between font-mono text-[11px] uppercase text-muted-foreground">
                    <span>{l.trading ? "● trading" : "○ chatter"} · {l.topic} · {l.source}</span>
                    <span>{new Date(l.at).toLocaleTimeString()}</span>
                  </div>
                  <p className="whitespace-pre-line">{l.transcript || <i className="text-muted-foreground">no speech</i>}</p>
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-2xl border border-border bg-card p-4">
            <p className="mb-2 text-sm font-medium">Analyse a chart photo</p>
            <label className="inline-flex h-9 cursor-pointer items-center justify-center rounded-md border border-input px-3 text-sm font-medium transition-colors hover:bg-accent">
              Upload photo
              <input type="file" accept="image/*" className="hidden" onChange={analyzePhoto} />
            </label>
          </div>
        </section>

        <section className="lg:col-span-3">
          <h2 className="mb-3 font-display text-2xl font-bold">Signals</h2>
          <div className="space-y-3">
            <p className="-mt-2 mb-4 text-sm text-muted-foreground">{synced ? "Synced to your account · deduplicated across all lives" : "Saved on this device · sign in to sync across devices"}</p>
            {signals.length === 0 && <div className="rounded-2xl border border-dashed border-border p-10 text-center text-muted-foreground">No signals yet. They’ll appear here the moment a trader calls one.</div>}
            {signals.map((s) => {
              const buy = s.direction === "BUY";
              return (
                <article key={s.id} className="animate-slide-in rounded-2xl border border-border bg-card p-5">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <span className={`rounded-md px-3 py-1 font-mono text-sm font-semibold ${buy ? "bg-success/15 text-success" : "bg-destructive/15 text-destructive"}`}>{s.direction}</span>
                      <span className="font-display text-xl font-bold">{s.symbol}</span>
                      {s.confidence != null && <span className="font-mono text-xs text-muted-foreground">{Math.round(Number(s.confidence) * 100)}%</span>}
                      {s.source_url && <a href={s.source_url} target="_blank" rel="noopener noreferrer" className="font-mono text-[11px] text-muted-foreground underline">source ↗</a>}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">{new Date(s.created_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</span>
                      <Button size="sm" variant="ghost" onClick={() => del(s.id)}>✕</Button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                    <Cell label="Entry" value={s.entry} tone="primary" />
                    <Cell label="Stop loss" value={s.stop_loss} tone="destructive" />
                    {(s.take_profits.length ? s.take_profits : ["—"]).map((t, i) => (
                      <Cell key={i} label={`TP${i + 1}`} value={t} tone="success" />
                    ))}
                  </div>
                  {s.quote && <p className="mt-4 border-l-2 border-primary pl-3 text-sm italic text-muted-foreground">“{s.quote}”</p>}
                </article>
              );
            })}
          </div>
        </section>
      </div>
      <p className="mt-10 text-center text-xs text-muted-foreground">AI can misread. Always check a signal before trading.</p>
    </main>
  );
}

type LiveSourceProps = {
  source: Source;
  index: number;
  vision: boolean;
  onSignal: (s: Signal, sourceUrl: string | null) => Promise<void>;
  onLog: (log: Log) => void;
  onRunningChange: (id: string, running: boolean) => void;
  onVisionDisabled: () => void;
  onRemove: (id: string) => void;
};

function LiveSource({ source, index, vision, onSignal, onLog, onRunningChange, onVisionDisabled, onRemove }: LiveSourceProps) {
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recRef = useRef<MediaRecorder | null>(null);
  const ctxRef = useRef<string[]>([]);
  const runningRef = useRef(false);
  const warnedSmallRef = useRef(false);
  const processingRef = useRef(false);
  const lastVisionRef = useRef(0);
  const ocrWarnedRef = useRef(false);
  const ocrTextRef = useRef(new WeakMap<HTMLCanvasElement, string>());
  const pendingRef = useRef<PendingSighting[]>([]);
  const visionRef = useRef(vision);
  visionRef.current = vision;

  useEffect(
    () => () => {
      runningRef.current = false;
      if (recRef.current?.state === "recording") recRef.current.stop();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    },
    [],
  );

  /** Grab an upscaled frame BEFORE OCR preprocessing: vision needs the original chart colours. */
  const grabFrame = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return null;
    const scale = Math.min(3, 3000 / v.videoWidth);
    const c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
    const crops = priceCrops(c);
    return {
      canvas: c,
      // Same pixels, opposite polarity: rescues pages that mix a light chart
      // with a dark positions overlay.
      altCanvas: cloneScaled(c, 1600),
      bottomCanvas: crops.canvases[0]!,
      chartCanvas: crops.canvases[1]!,
      invert: frameIsDark(c),
      width: v.videoWidth,
      height: v.videoHeight,
      imageDataUrl: c.toDataURL("image/jpeg", 0.8),
      crops: crops.urls,
      axisCanvas: axisStrip(c),
    };
  }, []);

  /**
   * Read the frame with the shared OCR worker. The full frame is read first;
   * the zoomed positions crop and the opposite-polarity copy are only used when
   * the first read did not produce a strong signal (saves seconds per chunk).
   */
  const readScreen = useCallback(async (frame: ReturnType<typeof grabFrame>, deep: boolean): Promise<string[]> => {
    if (!frame) return [];
    const read = async (canvas: HTMLCanvasElement, invert?: boolean) => {
      const cached = ocrTextRef.current.get(canvas);
      if (cached !== undefined) return cached;
      const g = canvas.getContext("2d")!;
      prepForOcr(g, canvas.width, canvas.height, invert);
      const w = await getOcrWorker();
      const text = (await w.recognize(canvas)).data.text;
      ocrTextRef.current.set(canvas, text);
      return text;
    };
    const texts = [await read(frame.canvas, frame.invert)];
    if (deep) {
      texts.push(await read(frame.bottomCanvas));
      texts.push(await read(frame.altCanvas, !frame.invert));
    }
    return texts;
  }, []);

  /** Read the right-hand price axis. Returns null when the chart is not visible. */
  const readAxisRange = useCallback(async (frame: ReturnType<typeof grabFrame>): Promise<{ min: number; max: number } | null> => {
    if (!frame) return null;
    try {
      const canvas = frame.axisCanvas;
      const g = canvas.getContext("2d")!;
      prepForOcr(g, canvas.width, canvas.height);
      const w = await getAxisOcrWorker();
      const { data } = await w.recognize(canvas);
      const nums = extractPrices(data.text);
      if (nums.length < 2) return null;
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      // Only trust an axis that is plausibly gold. A second chart panel (NAS100,
      // BTC, indices) must never veto a valid XAUUSD price.
      if (min < 1000 || max > 6000) return null;
      // A real gold axis spans a few dollars, not 30% of the price. A tiny
      // span means we only read the current-price label, so skip validation.
      if (max / min > 1.3 || max / min < 1.003) return null;
      return { min, max };
    } catch {
      return null;
    }
  }, []);

  const processChunk = useCallback(
    async (blob: Blob) => {
      // OCR is the bottleneck: process one chunk at a time and drop stale ones
      // instead of building a queue that keeps signals minutes behind the live.
      if (processingRef.current) return;
      processingRef.current = true;
      setBusy(true);
      try {
        const frame = grabFrame();
        if (frame && frame.width < 600 && !warnedSmallRef.current) {
          warnedSmallRef.current = true;
          toast.error(`Shared tab is only ${frame.width}px wide — maximise the browser or open the video fullscreen.`);
        }
        const audioBase64 = blob.size > 2000 ? toBase64(await blob.arrayBuffer()) : null;
        const speech = audioBase64
          ? await transcribeChunk({ data: { audioBase64, audioType: blob.type } })
              .then((r) => r.text)
              .catch((e) => {
                if (/payment|credit/i.test(String(e.message))) toast.error("Listening paused: AI credits ran out. Screen reading still works.", { id: "credits" });
                return "";
              })
          : "";
        if (speech) ctxRef.current = [...ctxRef.current.slice(-7), speech];

        // Fast path: full frame. A stop loss or several matching rows is already
        // strong evidence; otherwise zoom into the positions panel and re-read
        // the frame with the opposite polarity.
        const strong = (list: Signal[]) => list.some((c) => !!c.stop_loss || rowCount(c) > 1);
        const onOcrError = (e: unknown) => {
          console.error("ocr", e);
          if (!ocrWarnedRef.current) {
            ocrWarnedRef.current = true;
            toast.error(`Screen reader failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
          }
          return [] as string[];
        };
        let texts = await readScreen(frame, false).catch(onOcrError);
        let candidates = mergeSignals(texts.flatMap((t) => parseSignals(t)));
        if (frame && !strong(candidates)) {
          texts = await readScreen(frame, true).catch(() => texts);
          candidates = mergeSignals(texts.flatMap((t) => parseSignals(t)));
        }
        const screen = texts.join(" ");

        // Speech is a separate source: it can add the SL/TP that is missing from
        // a bare screen row, but it never replaces a screen-read entry.
        if (!candidates.some((c) => c.stop_loss) && ctxRef.current.length) {
          const spoken = parseSignals(ctxRef.current.slice(-2).join(" "));
          if (spoken.length) candidates = mergeSignals([...candidates, ...spoken]);
        }

        const trading = looksLikeTradingTalk(speech + " " + screen);
        let visionUsed = false;
        let visionSignal: Signal | null = null;

        // Vision is a slow last resort (local Llava can take 30s+): try it at
        // most once a minute so it never stalls the free OCR path.
        if (visionRef.current && frame && trading && !candidates.some(isActionable) && Date.now() - lastVisionRef.current > 60_000) {
          lastVisionRef.current = Date.now();
          try {
            const a = await analyzeChunk({
              data: { audioBase64, audioType: blob.type, imageDataUrl: frame.imageDataUrl, extraImages: frame.crops, context: ctxRef.current.join(" | "), transcript: speech },
            });
            visionUsed = true;
            if (a.transcript && a.transcript !== speech) ctxRef.current = [...ctxRef.current.slice(-7), a.transcript];
            if (isActionable(a.signal)) {
              // Local models sometimes omit optional fields; keep the UI safe.
              visionSignal = {
                ...a.signal,
                symbol: a.signal.symbol || "XAUUSD",
                take_profits: Array.isArray(a.signal.take_profits) ? a.signal.take_profits : [],
                quote: a.signal.quote ?? "",
                notes: a.signal.notes ?? "",
              };
              candidates = [visionSignal];
            }
          } catch (e) {
            const msg = String((e as Error)?.message ?? e);
            if (/payment|credit|402/i.test(msg)) {
              onVisionDisabled();
              toast.error("AI vision paused: credits ran out. Free screen reading still works.", { id: "vision-credits" });
            } else {
              console.error("vision", e);
              toast.error(`Vision unavailable: ${msg.slice(0, 120)}`, { id: "vision-error" });
            }
          }
        }

        // The on-screen price cluster is free; the chart axis costs another OCR
        // pass, so read it only when there is no cluster to validate against.
        const dominant = screen ? dominantPrice(screen) : null;
        let axis: { min: number; max: number } | null = null;
        if (candidates.length && !dominant && frame) axis = await readAxisRange(frame);
        const rejected: string[] = [];
        const validated = candidates
          .filter((c) => {
            const ref = c.entry ?? c.stop_loss;
            if (dominant && ref) {
              const p = Number(ref.split("-")[0]);
              if (Number.isFinite(p) && Math.abs(p - dominant) / dominant > 0.06) {
                rejected.push(`${ref} far from screen prices ~${dominant}`);
                return false;
              }
            }
            if (!axis) return true;
            if (priceInRange(ref, axis.min, axis.max, 0.06)) return true;
            rejected.push(`${ref} outside chart ${axis.min}–${axis.max}`);
            return false;
          })
          .map((c) => (axis ? { ...c, confidence: Math.min(0.98, c.confidence + 0.03) } : c));

        const emit: Signal[] = [];
        const held: { sig: Signal; hits: number }[] = [];
        for (const c of validated) {
          const r = mergeSighting(c, pendingRef.current);
          pendingRef.current = r.pending;
          if (r.emit) emit.push(c);
          else held.push({ sig: c, hits: r.pending.find((p) => p.sig === c)?.hits ?? 1 });
        }

        const now = Date.now();
        onLog({
          id: now,
          at: now,
          trading: trading || visionUsed,
          topic: visionUsed
            ? "vision check"
            : emit.length
              ? emit.map((s) => `${s.direction} setup`).join(" + ")
              : held.length
                ? "awaiting confirmation"
                : trading
                  ? "market talk"
                  : "chatter",
          source: source.url || "screen",
          transcript: [
            frame ? `📐 ${frame.width}x${frame.height}` : "",
            speech && `🎧 ${speech}`,
            `👁 ${(() => {
              const flat = screen.replace(/\s+/g, " ").trim();
              return flat.length > 900 ? `…${flat.slice(-900)}` : flat || "(no text read on screen)";
            })()}`,
            validated.length
              ? `🎯 ${validated.map((c) => `${c.direction} ${c.entry ?? "—"}${c.stop_loss ? ` / SL ${c.stop_loss}` : ""}${rowCount(c) > 1 ? ` ×${rowCount(c)}` : ""}`).join(" · ")}`
              : "",
            axis ? `🧭 chart ${axis.min}–${axis.max}${dominant ? ` · cluster ${dominant}` : ""}` : dominant ? `📊 cluster ${dominant}` : "",
            rejected.length ? `⛔ ${rejected.join(" · ")}` : "",
            held.length ? `⏳ ${held.map((h) => `${h.sig.direction} ${h.sig.entry ?? "—"} ${h.hits}×`).join(" · ")}` : "",
            visionUsed
              ? isActionable(visionSignal)
                ? `🤖 ${visionSignal.symbol} ${visionSignal.direction} · ${visionSignal.entry ?? "—"} / SL ${visionSignal.stop_loss ?? "—"}`
                : "🤖 no setup visible in this frame"
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
        });
        for (const signal of emit) await onSignal(signal, source.url);
      } catch (e) {
        console.error(e);
        toast.error(`Live ${index + 1}: could not read one segment`);
      } finally {
        processingRef.current = false;
        setBusy(false);
      }
    },
    [grabFrame, index, onLog, onSignal, onVisionDisabled, readAxisRange, readScreen, source.url],
  );

  const analyzeNow = useCallback(async () => {
    const frame = grabFrame();
    if (!frame) {
      toast.error("Start sharing a tab first");
      return;
    }
    setBusy(true);
    try {
      // Free OCR first: one click tells you immediately whether the current
      // frame contains a readable setup, without waiting for the next chunk.
      const texts = await readScreen(frame, true);
      const screen = texts.join(" ");
      const parsed = mergeSignals(texts.flatMap((t) => parseSignals(t))).filter(isActionable);
      const now = Date.now();
      if (parsed.length) {
        onLog({
          id: now,
          at: now,
          trading: true,
          topic: "manual scan",
          source: source.url || "screen",
          transcript: `👁 ${screen.replace(/\s+/g, " ").trim().slice(-700)}\n🎯 ${parsed.map((s) => `${s.direction} ${s.entry ?? "—"}${s.stop_loss ? ` / SL ${s.stop_loss}` : ""}`).join(" · ")}`,
        });
        for (const signal of parsed) await onSignal(signal, source.url);
        toast.success(`Screen read: ${parsed.length} setup${parsed.length === 1 ? "" : "s"} found`);
        return;
      }
      onLog({
        id: now,
        at: now,
        trading: false,
        topic: "manual scan",
        source: source.url || "screen",
        transcript: `👁 ${screen.replace(/\s+/g, " ").trim().slice(-700) || "(no text read on screen)"}`,
      });
      toast.info("No entry + direction read on this frame — try again when the trade panel is visible");
    } catch (e) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, [grabFrame, onLog, onSignal, readScreen, source.url]);

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    onRunningChange(source.id, false);
    if (recRef.current?.state === "recording") recRef.current.stop();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, [onRunningChange, source.id]);

  const recordNext = useCallback(() => {
    const stream = streamRef.current;
    if (!stream || !runningRef.current) return;
    const audio = stream.getAudioTracks();
    if (!audio.length) {
      setTimeout(() => {
        if (!runningRef.current) return;
        processChunk(new Blob());
        recordNext();
      }, CHUNK_MS);
      return;
    }
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
    const rec = new MediaRecorder(new MediaStream(audio), mime ? { mimeType: mime } : undefined);
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
    rec.onstop = () => {
      processChunk(new Blob(parts, { type: rec.mimeType }));
      recordNext();
    };
    recRef.current = rec;
    rec.start();
    setTimeout(() => rec.state === "recording" && rec.stop(), CHUNK_MS);
  }, [processChunk]);

  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: true });
      if (!stream.getAudioTracks().length) toast.warning("No sound shared — tick “Share tab audio” to let the AI listen.");
      streamRef.current = stream;
      stream.getVideoTracks()[0]?.addEventListener("ended", stop);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      runningRef.current = true;
      setRunning(true);
      onRunningChange(source.id, true);
      recordNext();
    } catch {
      toast.error("Sharing was cancelled");
    }
  };

  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-mono text-[11px] uppercase tracking-widest text-muted-foreground">Live {index + 1} {running && <span className="text-success">●</span>}</p>
          <p className="truncate font-mono text-xs">{source.url}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {running ? (
            <Button size="sm" variant="destructive" onClick={stop}>Stop</Button>
          ) : (
            <Button size="sm" onClick={start}>Share tab</Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onRemove(source.id)}>✕</Button>
        </div>
      </div>
      <video ref={videoRef} muted playsInline className="aspect-video w-full rounded-xl bg-background object-contain" />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{running ? (busy ? "Analysing…" : "Listening & watching") : "Not sharing"}</p>
        <Button size="sm" variant="outline" disabled={!running || busy} onClick={analyzeNow}>Scan frame (OCR)</Button>
      </div>
    </div>
  );
}

function Cell({ label, value, tone }: { label: string; value: string | null; tone: "primary" | "destructive" | "success" }) {
  const c = tone === "primary" ? "text-primary" : tone === "destructive" ? "text-destructive" : "text-success";
  return (
    <div className="rounded-xl bg-secondary p-3">
      <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{label}</div>
      <div className={`font-mono text-lg font-semibold ${c}`}>{value ?? "—"}</div>
    </div>
  );
}

function CloudAuth() {
  const [email, setEmail] = useState<string | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [emailInput, setEmailInput] = useState("");
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"in" | "up">("in");

  useEffect(() => {
    let active = true;
    const update = (s: Session | null) => {
      if (active) setEmail(s?.user?.email ?? null);
    };
    supabase.auth.getSession().then(({ data }) => update(data.session));
    const { data } = supabase.auth.onAuthStateChange((_event, session) => update(session));
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, []);

  if (email === undefined) return null;
  if (email)
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="max-w-[180px] truncate">{email}</span>
        <button className="underline" onClick={() => void supabase.auth.signOut()}>Sign out</button>
      </div>
    );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r =
      mode === "in"
        ? await supabase.auth.signInWithPassword({ email: emailInput, password })
        : await supabase.auth.signUp({ email: emailInput, password, options: { emailRedirectTo: window.location.origin } });
    if (r.error) {
      toast.error(r.error.message);
      return;
    }
    if (mode === "up" && !r.data.session) toast.success("Check your email to confirm your account");
  };

  if (!open)
    return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Sign in to sync</Button>;

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-2">
      <Input type="email" required placeholder="Email" value={emailInput} onChange={(e) => setEmailInput(e.target.value)} className="h-8 w-40" />
      <Input type="password" required minLength={6} placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} className="h-8 w-40" />
      <Button size="sm" type="submit">{mode === "in" ? "Sign in" : "Create"}</Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => setMode(mode === "in" ? "up" : "in")}>{mode === "in" ? "Create account" : "Have account?"}</Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => void supabase.auth.signInWithOAuth({ provider: "google", options: { redirectTo: window.location.origin } })}>Google</Button>
      <Button size="sm" type="button" variant="ghost" onClick={() => setOpen(false)}>✕</Button>
    </form>
  );
}
