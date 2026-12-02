export type Signal = {
  direction: "BUY" | "SELL";
  symbol: string;
  entry: string | null;
  stop_loss: string | null;
  take_profits: string[];
  confidence: number;
  quote: string;
  notes: string;
};

export type Analysis = {
  is_trading_talk: boolean;
  topic: string;
  transcript: string;
  signal: Signal | null;
};

const norm = (v: string | null | undefined) =>
  (v ?? "")
    .split(/[^0-9.]+/)
    .filter(Boolean)
    .map((n) => String(parseFloat(n)))
    .join("-");

/** OCR reads the same row a cent or two apart; treat near-identical prices as the same call. */
function samePrice(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return !a && !b;
  const x = Number(a.split("-")[0]);
  const y = Number(b.split("-")[0]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return norm(a) === norm(b);
  return Math.abs(x - y) / Math.max(Math.abs(x), Math.abs(y)) <= 0.0015;
}

/** Same direction + same entry + same SL within the window = the streamer repeating the same call. */
export function isDuplicateSignal(
  next: Signal,
  recent: { signal: Signal; at: number }[],
  now = Date.now(),
  windowMs = 10 * 60 * 1000,
) {
  return recent.some(
    (r) =>
      now - r.at < windowMs &&
      r.signal.direction === next.direction &&
      samePrice(r.signal.entry, next.entry) &&
      samePrice(r.signal.stop_loss, next.stop_loss),
  );
}

/** A signal is actionable only with a direction and at least entry or stop loss. */
export function isActionable(s: Signal | null): s is Signal {
  return !!s && (s.direction === "BUY" || s.direction === "SELL") && !!(norm(s.entry) || norm(s.stop_loss));
}

export function formatSignalText(s: Signal) {
  const tps = s.take_profits.length ? s.take_profits.map((t, i) => `TP${i + 1}: ${t}`).join("\n") : "TP: —";
  return `🟡 ${s.symbol} ${s.direction}\nEntry: ${s.entry ?? "—"}\nSL: ${s.stop_loss ?? "—"}\n${tps}\nConfidence: ${Math.round(s.confidence * 100)}%${s.quote ? `\n\n“${s.quote}”` : ""}`;
}

/**
 * Tesseract swaps lookalikes on small chart fonts: 356O.5O, 26O3.6I, 5ell.
 * Fix only tokens that are already mostly numeric, so real words stay intact.
 */
const CONFUSABLE_KEYS = /^[0-9OoQDIl|SsZzGgBbTtAa.,;:\-_]+$/;
const CONFUSABLE_MAP: Record<string, string> = {
  O: "0", o: "0", Q: "0", D: "0",
  I: "1", l: "1", "|": "1",
  S: "5", s: "5",
  Z: "2", z: "2",
  G: "6", B: "8", T: "7", A: "4",
};

export function normalizeOcrText(raw: string) {
  let text = raw
    .replace(/\u00a0/g, " ")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  text = text.replace(/[^\s]+/g, (token) => {
    const digits = (token.match(/\d/g) ?? []).length;
    const numeric = (token.match(/[0-9OoQDIl|SsZzGgBbTtAa]/g) ?? []).length;
    if (!digits || numeric < 3 || !CONFUSABLE_KEYS.test(token)) return token;
    return [...token].map((ch) => CONFUSABLE_MAP[ch] ?? ch).join("");
  });
  return text
    // 3,560.50 / 3.560,50 / 3 560.50 / 3 560 50 — every broker/locale variant.
    .replace(/(?<!\d)(\d{1,2})[.,](\d{3})[.,](\d{1,3})(?!\d)/g, "$1$2.$3")
    .replace(/(?<!\d)(\d{1,2})\s(\d{3})[.,](\d{1,3})(?!\d)/g, "$1$2.$3")
    .replace(/(?<!\d)(\d{1,2})\s(\d{3})\s(\d{2})(?!\d)/g, "$1$2.$3")
    .replace(/(?<![\d.])(\d{4})[.,](\d{1,3})(?!\d)/g, "$1.$2")
    .replace(/(\d{4})\s+(\d{2})(?!\d)/g, "$1.$2");
}

/** Four-digit gold prices only. Rejects volumes (0.50) and P/L values (494.00). */
const NUM = String.raw`(?<![\d.,])(\d{4}(?:\.\d{1,3})?)(?!\d)`;
const GOLD_MIN = 1000;
const GOLD_MAX = 20000;

const toPrice = (s: string | undefined | null) => {
  if (!s) return null;
  const n = parseFloat(s.replace(",", "."));
  return Number.isFinite(n) && n >= GOLD_MIN && n <= GOLD_MAX ? String(n) : null;
};

/**
 * Streamers render BUY/SELL in tiny caps, so Tesseract returns "seII", "sef",
 * "scl", "5ell", "sells"... Instead of enumerating every broken word, these
 * token patterns accept the OCR lookalikes (I/l/1/f, S/5, E/C).
 */
const BUY_TOKEN = /^(?:b[uvi1yl][yi1ul]?|long|1ong|lon9)$/;
const SELL_TOKEN = /^(?:s[ec][il1f]{1,3}s?|slll?s?|sedl|se|5[ec][il1f]{1,3}s?|short|sh0rt|sh0r7)$/;

export function directionOfToken(token: string): "BUY" | "SELL" | null {
  const t = token.toLowerCase();
  if (BUY_TOKEN.test(t)) return "BUY";
  if (SELL_TOKEN.test(t)) return "SELL";
  return null;
}

const WORD_RE = /(?<![A-Za-z0-9])[A-Za-z0-9]{1,7}(?![A-Za-z0-9])/g;
type DirHit = { index: number; end: number; dir: "BUY" | "SELL" };

function directionHits(text: string): DirHit[] {
  const hits: DirHit[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    const dir = directionOfToken(m[0]);
    if (dir) hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, dir });
  }
  return hits;
}

const NUM_TEST = new RegExp(NUM);
/** A direction word only anchors a block when a gold price is next to it. */
function priceNear(text: string, hit: DirHit) {
  return NUM_TEST.test(text.slice(Math.max(0, hit.index - 32), Math.min(text.length, hit.end + 150)));
}

// XAUUSD, XAUUSDm, XAU/USD, XAU-USD, GOLD, GOLDm — plus OCR variants of the final D.
const SYMBOL_RE = /(?<![a-z])(?:xau\s*[/_-]?\s*us[a-z]?[d0o][a-z]{0,3}|gold[a-z]{0,3})(?![a-z])/gi;

const SL_RE = new RegExp(String.raw`(?<![a-z])(?:s\s*[./\\]?\s*l|stop\s*loss|stop)\.?\s*\d{0,2}\s*(?:at|is|[:=@-])?\s*` + NUM, "i");
const TP_RE = new RegExp(String.raw`(?<![a-z])(?:t\s*[./\\]?\s*p\s*\d{0,2}|take\s*profit\s*\d{0,2}|target\s*\d{0,2})\.?\s*(?:at|is|[:=@-])?\s*` + NUM, "gi");
const DASH = String.raw`(?:-|\u2013|\u2014|\u2192|=>|to|>)`;
const ENTRY_RE = new RegExp(String.raw`(?<![a-z])(?:entry|enter|open(?:\s*price)?|@)(?![a-z])\s*(?:at|is|[:=@])?\s*-?\s*` + NUM + String.raw`(?:\s*` + DASH + String.raw`\s*` + NUM + `)?`, "i");
// "3560.91 - 3555.90", "3560.91 → 3555.90", "3560.91 to 3555.90" — a dashed pair.
const PAIR_RE = new RegExp(NUM + String.raw`\s*` + DASH + String.raw`\s*` + NUM, "i");

type PriceHit = { value: string; index: number };

function priceHits(block: string): PriceHit[] {
  return [...block.matchAll(new RegExp(NUM, "g"))]
    .map((m) => ({ value: toPrice(m[1]), index: (m.index ?? 0) + m[0].lastIndexOf(m[1]!) }))
    .filter((p): p is PriceHit => !!p.value);
}

function parseBlock(block: string, direction: "BUY" | "SELL", raw: string): Signal | null {
  const prices = priceHits(block);
  if (!prices.length) return null;
  const used = new Set<number>();

  const slM = block.match(SL_RE);
  let stopLoss = slM ? toPrice(slM[1]) : null;
  const slLabel = !!stopLoss;
  if (slM && slM[1]) used.add((slM.index ?? 0) + slM[0].lastIndexOf(slM[1]));

  const tps: string[] = [];
  for (const m of block.matchAll(TP_RE)) {
    const p = toPrice(m[1]);
    if (!p) continue;
    used.add((m.index ?? 0) + m[0].lastIndexOf(m[1]!));
    if (!tps.includes(p)) tps.push(p);
  }

  const eM = block.match(ENTRY_RE);
  let entry = eM ? [toPrice(eM[1]), eM[2] ? toPrice(eM[2]) : null].filter(Boolean).join("-") || null : null;

  // MT5 lists often print the pair without labels: "3561.00 - 3560.72".
  let pairStop: string | null = null;
  if (!entry) {
    const pairM = block.match(PAIR_RE);
    if (pairM) {
      const a = toPrice(pairM[1]);
      const b = toPrice(pairM[2]);
      if (a && b) {
        // MT5 prints columns left-to-right as entry, then S/L.
        entry = a;
        pairStop = b;
        used.add((pairM.index ?? 0) + pairM[0].lastIndexOf(pairM[1]!));
        used.add((pairM.index ?? 0) + pairM[0].lastIndexOf(pairM[2]!));
      }
    }
  }

  if (!entry) {
    const free = prices.filter((p) => !used.has(p.index));
    if (!free.length) return null;
    // The price that actually repeats on this row beats a stray token from an
    // overlay (e.g. 5610) — charts print the open price several times.
    const freq = new Map<string, { n: number; first: number }>();
    for (const p of free) {
      const rec = freq.get(p.value) ?? { n: 0, first: p.index };
      rec.n += 1;
      freq.set(p.value, rec);
    }
    entry = [...freq.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)[0]?.[0] ?? null;
  }
  if (!entry) return null;

  const entryNum = Number(entry.split("-")[0]);
  if (!Number.isFinite(entryNum)) return null;

  const validSl = (v: string | null) => {
    if (!v) return false;
    const n = Number(v);
    const okSide = direction === "SELL" ? n > entryNum : n < entryNum;
    return okSide && Math.abs(n - entryNum) / entryNum <= 0.05;
  };

  if (stopLoss && !validSl(stopLoss)) stopLoss = null;
  if (!stopLoss && pairStop && validSl(pairStop)) stopLoss = pairStop;

  const takeProfits = tps
    .filter((t) => {
      const n = Number(t);
      const okSide = direction === "SELL" ? n < entryNum : n > entryNum;
      return okSide && Math.abs(n - entryNum) / entryNum <= 0.05;
    })
    .slice(0, 3);

  let confidence = stopLoss ? (slLabel ? 0.92 : 0.84) : 0.62;
  if (stopLoss && takeProfits.length) confidence = slLabel ? 0.95 : 0.88;

  return {
    direction,
    symbol: "XAUUSD",
    entry,
    stop_loss: stopLoss,
    take_profits: takeProfits,
    confidence,
    quote: raw.slice(0, 160).trim(),
    notes: "",
  };
}

/**
 * Layout-agnostic extraction: the text is cut at every gold-symbol or
 * buy/sell anchor, so MT5 rows, mobile tickets, overlay cards and speech all
 * become independent blocks. One screen can yield several positions.
 */
export function parseSignals(raw: string): Signal[] {
  const text = normalizeOcrText(raw);
  const anchors: { index: number; end: number; dir?: "BUY" | "SELL"; symbol?: boolean }[] = [];
  for (const m of text.matchAll(SYMBOL_RE)) anchors.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, symbol: true });
  for (const hit of directionHits(text)) {
    // Ignore stray words ("se", "bi") in captions unless a gold price is close.
    if (priceNear(text, hit)) anchors.push(hit);
  }
  anchors.sort((a, b) => a.index - b.index || b.end - a.end);
  if (!anchors.length) return [];

  const out: Signal[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]!;
    const stop = i + 1 < anchors.length ? anchors[i + 1]!.index : text.length;
    const block = text.slice(anchor.index, Math.min(stop, anchor.index + 240));
    let direction = anchor.dir;
    if (!direction) direction = directionHits(block.slice(0, 80))[0]?.dir;
    if (!direction) {
      // Spoken/uncertain order: "buy gold", "sell XAUUSD" — direction sits before the symbol.
      const before = directionHits(text.slice(Math.max(0, anchor.index - 40), anchor.index));
      direction = before[before.length - 1]?.dir;
    }
    if (!direction) continue;
    const sig = parseBlock(block, direction, raw);
    if (sig) out.push(sig);
  }

  const seen = new Set<string>();
  const unique = out.filter((s) => {
    const key = `${s.direction}|${norm(s.entry)}|${norm(s.stop_loss)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return mergeNearby(unique);
}

/** Combine results from several OCR passes (full frame + crops) without duplicates. */
export function mergeSignals(list: Signal[]): Signal[] {
  const seen = new Set<string>();
  const unique = list.filter((s) => {
    const key = `${s.direction}|${norm(s.entry)}|${norm(s.stop_loss)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return mergeNearby(unique);
}

/**
 * A trader scaling into one idea prints several nearly identical rows. Those
 * are one call, not five Telegram messages, so collapse them into the row with
 * the most data.
 */
function mergeNearby(list: Signal[]): Signal[] {
  const out: Signal[] = [];
  const rows = new Map<Signal, number>();
  for (const sig of list) {
    const twin = out.find((o) => {
      if (o.direction !== sig.direction || !o.entry || !sig.entry) return false;
      const a = Number(o.entry.split("-")[0]);
      const b = Number(sig.entry.split("-")[0]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (Math.abs(a - b) / Math.max(a, b) > 0.003) return false;
      if (o.stop_loss && sig.stop_loss) {
        const sa = Number(o.stop_loss);
        const sb = Number(sig.stop_loss);
        if (Number.isFinite(sa) && Number.isFinite(sb) && Math.abs(sa - sb) / Math.max(sa, sb) > 0.003) return false;
      }
      return true;
    });
    if (!twin) {
      const copy = { ...sig, take_profits: [...sig.take_profits] };
      out.push(copy);
      rows.set(copy, 1);
      continue;
    }
    rows.set(twin, (rows.get(twin) ?? 1) + 1);
    if (!twin.stop_loss && sig.stop_loss) twin.stop_loss = sig.stop_loss;
    if (!twin.take_profits.length && sig.take_profits.length) twin.take_profits = [...sig.take_profits];
    twin.confidence = Math.max(twin.confidence, sig.confidence);
  }
  for (const sig of out) {
    const n = rows.get(sig) ?? 1;
    // Several near-identical rows = real scaled-in positions, not one bad OCR read.
    if (n > 1) {
      sig.notes = `rows:${n}`;
      sig.confidence = Math.max(sig.confidence, 0.7);
    }
  }
  return out;
}

/** How many matching rows/passes produced this signal (2+ = cross-confirmed). */
export function rowCount(sig: Signal | null | undefined) {
  const n = Number((sig?.notes ?? "").match(/rows:(\d+)/)?.[1] ?? 1);
  return Number.isFinite(n) ? n : 1;
}

export type PendingSighting = { sig: Signal; at: number; hits: number };

const priceOf = (v: string | null | undefined) => {
  if (!v) return null;
  const n = Number(v.split("-")[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Emission rules:
 * - a stop loss (labelled or paired) is strong evidence -> send immediately
 * - several matching rows on screen (scaled-in positions / two OCR passes) -> send
 * - a bare entry row needs a second sighting within 90s. Drift between reads is
 *   tiny (<0.1%), while a wrong digit moves the price by ~0.3%, so it still
 *   filters one-off OCR misreads without holding real signals forever.
 */
export function mergeSighting(
  sig: Signal,
  pending: PendingSighting[],
  now = Date.now(),
  windowMs = 90_000,
): { emit: boolean; pending: PendingSighting[] } {
  if (sig.confidence >= 0.84 || sig.stop_loss || rowCount(sig) > 1) return { emit: true, pending };
  const live = pending.filter((p) => now - p.at < windowMs);
  const entry = priceOf(sig.entry ?? sig.stop_loss);
  const add = () => ({ emit: false, pending: [...live.slice(-15), { sig, at: now, hits: 1 }] });
  if (entry == null) return add();
  const hit = live.find((p) => {
    if (p.sig.direction !== sig.direction) return false;
    const e = priceOf(p.sig.entry ?? p.sig.stop_loss);
    return e != null && Math.abs(e - entry) / Math.max(e, entry) <= 0.0015;
  });
  if (hit) {
    hit.hits += 1;
    hit.at = now;
    return { emit: true, pending: live };
  }
  return add();
}

/** Backwards-compatible single result: the last position visible on screen. */
export function parseSignalText(raw: string): Signal | null {
  const all = parseSignals(raw);
  return all.length ? all[all.length - 1]! : null;
}

/** All plausible gold prices in a text slice — used to validate against the chart axis. */
export function extractPrices(raw: string): number[] {
  const text = normalizeOcrText(raw);
  return [...new Set([...text.matchAll(new RegExp(NUM, "g"))].map((m) => Number(m[1])))];
}

/** True when a parsed price sits inside the visible chart axis (with a small margin). */
export function priceInRange(price: string | null, min: number, max: number, margin = 0.03) {
  if (!price) return true;
  const p = Number(price.split("-")[0]);
  if (!Number.isFinite(p)) return true;
  return p >= min * (1 - margin) && p <= max * (1 + margin);
}

/**
 * The price cluster that dominates a frame. Open positions, the bid/ask and
 * the axis all repeat the same gold level; a lone token from an advert does
 * not. Used as a second, layout-independent sanity check when the chart axis
 * is not readable.
 */
export function dominantPrice(raw: string): number | null {
  const prices = extractPrices(raw);
  if (prices.length < 3) return null;
  let best: { price: number; votes: number } | null = null;
  for (const p of prices) {
    if (p < 1000 || p > 6000) continue;
    const votes = prices.filter((q) => Math.abs(q - p) / p <= 0.005).length;
    if (!best || votes > best.votes) best = { price: p, votes };
  }
  return best && best.votes >= 3 ? best.price : null;
}

export function looksLikeTradingTalk(text: string) {
  return /\b(buy|sell|long|short|entry|stop|sl|tp|take profit|target|gold|xau|support|resistance|pips?)\b/i.test(text);
}
