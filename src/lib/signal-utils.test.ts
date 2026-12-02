import { describe, it, expect } from "vitest";
import { isDuplicateSignal, isActionable, type Signal } from "./signal-utils";

const s = (o: Partial<Signal> = {}): Signal => ({
  direction: "BUY", symbol: "XAUUSD", entry: "2350", stop_loss: "2340", take_profits: ["2360"],
  confidence: 0.9, quote: "", notes: "", ...o,
});

describe("signals", () => {
  it("repeat of the same call within 10 minutes is a duplicate", () => {
    expect(isDuplicateSignal(s({ entry: "2350.0" }), [{ signal: s(), at: 0 }], 5 * 60 * 1000)).toBe(true);
  });
  it("same call after 10 minutes is new", () => {
    expect(isDuplicateSignal(s(), [{ signal: s(), at: 0 }], 11 * 60 * 1000)).toBe(false);
  });
  it("opposite direction is not a duplicate", () => {
    expect(isDuplicateSignal(s({ direction: "SELL" }), [{ signal: s(), at: 0 }], 1000)).toBe(false);
  });
  it("OCR jitter of a few cents is still the same call", () => {
    expect(isDuplicateSignal(s({ entry: "2350.40" }), [{ signal: s(), at: 0 }], 1000)).toBe(true);
    expect(isDuplicateSignal(s({ entry: "2360" }), [{ signal: s(), at: 0 }], 1000)).toBe(false);
  });
  it("signal without entry and stop loss is not actionable", () => {
    expect(isActionable(s({ entry: null, stop_loss: null }))).toBe(false);
    expect(isActionable(s())).toBe(true);
  });
});

import { parseSignalText, parseSignals, priceInRange, dominantPrice } from "./signal-utils";
describe("free text parser", () => {
  it("reads MT5-style screen text", () => {
    const s = parseSignalText("XAUUSDm sell 0.4 3879.177 sl: 3890.50 tp: 3860.00 tp: 3845");
    expect(s?.direction).toBe("SELL");
    expect(s?.entry).toBe("3879.177");
    expect(s?.stop_loss).toBe("3890.5");
    expect(s?.take_profits).toEqual(["3860", "3845"]);
  });
  it("reads spoken call", () => {
    const s = parseSignalText("guys we buy gold now entry 2345 stop loss at 2335 take profit 1 2360 take profit 2 2375");
    expect(s).toMatchObject({ direction: "BUY", entry: "2345", stop_loss: "2335", take_profits: ["2360", "2375"] });
  });
  it("ignores chatter without prices", () => {
    expect(parseSignalText("thanks for the follow, buy me a coffee")).toBeNull();
  });
  it("reads OCR-garbled buy/sell directions from a live position list", () => {
    const s = parseSignalText("XAUUSD, scl 0.50 494 00 Follow 3561.01 tp 513.00");
    expect(s).toMatchObject({ direction: "SELL", entry: "3561.01" });
    expect(parseSignalText("XAUUSD, bi 3561.00")?.direction).toBe("BUY");
  });
  it("ignores a stray 4-digit token when a decimal price repeats", () => {
    const s = parseSignalText("XAUUSD, bi 3561.00 5610 3561.00 3561.00");
    expect(s).toMatchObject({ direction: "BUY", entry: "3561" });
  });
  it("uses prices of the last position when several are visible", () => {
    const s = parseSignalText("XAUUSD, scl 3561.00 - 3560.72 XAUUSD, sedl 2603.61 sl 1 = 2605.00 tp1 = 2601.00");
    expect(s).toMatchObject({ direction: "SELL", entry: "2603.61", stop_loss: "2605", take_profits: ["2601"] });
  });
  it("reads an unlabelled entry-stop pair from a position list", () => {
    const s = parseSignalText("XAUUSD, scl 0.50 3560.72 - 3561.00");
    expect(s).toMatchObject({ direction: "SELL", entry: "3560.72", stop_loss: "3561" });
  });
  it("drops a stop loss that sits on the losing side of the entry", () => {
    const s = parseSignalText("XAUUSD, scl 0.50 3561.00 - 3560.72");
    expect(s).toMatchObject({ direction: "SELL", entry: "3561", stop_loss: null });
  });
  it("drops a take profit that sits on the losing side of the entry", () => {
    const s = parseSignalText("XAUUSD sell 3560 tp 3575");
    expect(s).toMatchObject({ direction: "SELL", entry: "3560", take_profits: [] });
  });
  it("repairs OCR lookalikes on light-theme chart fonts", () => {
    const s = parseSignalText("XAUUSD SELL 0.50 356O.5O SL 3565.OO TP 355O.OO");
    expect(s).toMatchObject({ direction: "SELL", entry: "3560.5", stop_loss: "3565", take_profits: ["3550"] });
  });
  it("works with GOLD and XAU/USD symbols", () => {
    expect(parseSignalText("GOLD BUY 3560 SL 3550 TP 3570")).toMatchObject({ direction: "BUY", entry: "3560", stop_loss: "3550" });
    expect(parseSignalText("XAU/USD sell 3560 sl 3570 tp 3540")).toMatchObject({ direction: "SELL", entry: "3560" });
  });
  it("returns every open position instead of only the last row", () => {
    const all = parseSignals("XAUUSD, scl 3560.72 - 3561.00 XAUUSD, bi 3548.00 sl 3540.00 tp 3560.00");
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ direction: "SELL", entry: "3560.72", stop_loss: "3561" });
    expect(all[1]).toMatchObject({ direction: "BUY", entry: "3548", stop_loss: "3540", take_profits: ["3560"] });
  });
  it("collapses scaled-in rows into one call", () => {
    const all = parseSignals("XAUUSD sell 3561.00 sl 3565.00 XAUUSD sell 3561.05 sl 3565.10 XAUUSD sell 3561.10 sl 3565.20");
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ direction: "SELL", entry: "3561", stop_loss: "3565" });
  });
  it("reads dotted S.L. and T.P. labels", () => {
    const s = parseSignalText("XAUUSD buy 3560 s.l. 3550 t.p. 3570");
    expect(s).toMatchObject({ direction: "BUY", entry: "3560", stop_loss: "3550", take_profits: ["3570"] });
  });
  it("reads broker prices with thousands separators", () => {
    const s = parseSignalText("XAUUSD buy 3,560.50 sl 3,550.00 tp 3,570.00");
    expect(s).toMatchObject({ direction: "BUY", entry: "3560.5", stop_loss: "3550", take_profits: ["3570"] });
  });
  it("rejects a five-digit account number and three-digit profit", () => {
    const s = parseSignalText("XAUUSD sell 12345.00 0.50 profit 494.00 entry 3561.00");
    expect(s?.entry).toBe("3561");
  });
  it("validates entries against the visible chart axis", () => {
    expect(priceInRange("3561", 3500, 3600)).toBe(true);
    expect(priceInRange("5610", 3500, 3600)).toBe(false);
    expect(priceInRange(null, 3500, 3600)).toBe(true);
  });
  it("finds the dominant on-screen price cluster and ignores outliers", () => {
    expect(dominantPrice("XAUUSD 3561.00 3561.05 3560.90 3561.20 5610")).toBe(3561);
    expect(dominantPrice("profit 494.00 513.00 500.00")).toBeNull();
  });
  it("reads numbered MT5 stop-loss and take-profit labels", () => {
    const s = parseSignalText("XAUUSDm sell 0.02 2603.61 sl 1 = 2605.00 tp1 = 2601.00");
    expect(s).toMatchObject({ direction: "SELL", entry: "2603.61", stop_loss: "2605", take_profits: ["2601"] });
  });
});

import { directionOfToken, mergeSighting, rowCount, type PendingSighting } from "./signal-utils";

describe("live position list (OBS overlay)", () => {
  const rows = [
    "XAUUSD, sell 0.50 3 560.91 - 3 555.90 250.50",
    "XAUUSD, sell 0.50 3 560.98 - 3 555.90 254.00",
    "XAUUSD, sell 0.50 3 561.11 - 3 555.90 260.50",
    "XAUUSD, sell 0.50 3 561.01 - 3 555.90 255.50",
    "XAUUSD, sell 0.50 3 561.12 - 3 555.90 261.00",
    "XAUUSD, sell 0.50 3 561.35 - 3 555.90 274.50",
  ].join("\n");

  it("collapses six scaled-in rows into one cross-confirmed signal", () => {
    const all = parseSignals(rows);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ direction: "SELL", entry: "3560.91", stop_loss: null });
    expect(rowCount(all[0])).toBe(6);
  });
  it("does not mistake the repeated current price for a stop loss", () => {
    const s = parseSignalText("XAUUSD, sell 0.50 3 560.91 → 3 555.90");
    expect(s).toMatchObject({ direction: "SELL", entry: "3560.91", stop_loss: null, take_profits: [] });
  });
  it("reads European broker prices", () => {
    const s = parseSignalText("XAUUSD buy 3.560,50 sl 3.550,00 tp 3.570,00");
    expect(s).toMatchObject({ direction: "BUY", entry: "3560.5", stop_loss: "3550", take_profits: ["3570"] });
  });
});

describe("OCR direction lookalikes", () => {
  it("recognises tiny-caps sell/buy variants", () => {
    expect(directionOfToken("seII")).toBe("SELL");
    expect(directionOfToken("sef")).toBe("SELL");
    expect(directionOfToken("scl")).toBe("SELL");
    expect(directionOfToken("5ell")).toBe("SELL");
    expect(directionOfToken("sells")).toBe("SELL");
    expect(directionOfToken("bi")).toBe("BUY");
    expect(directionOfToken("bvy")).toBe("BUY");
    expect(directionOfToken("big")).toBeNull();
    expect(directionOfToken("self")).toBe("SELL");
  });
  it("parses a row whose SELL was misread as seII", () => {
    expect(parseSignalText("XAUUSD, seII 0.50 3 560.91 250.50")).toMatchObject({ direction: "SELL", entry: "3560.91" });
  });
  it("ignores direction-like words in captions when no price is near", () => {
    const text = "bi everyone thanks for watching ".repeat(8) + "XAUUSD buy 3560 sl 3550";
    expect(parseSignalText(text)).toMatchObject({ direction: "BUY", entry: "3560", stop_loss: "3550" });
  });
});

describe("emission rules", () => {
  const bare = (entry: string): Signal => ({
    direction: "SELL", symbol: "XAUUSD", entry, stop_loss: null, take_profits: [],
    confidence: 0.62, quote: "", notes: "",
  });

  it("sends a labelled setup immediately", () => {
    expect(mergeSighting({ ...bare("3560"), stop_loss: "3565", confidence: 0.92 }, []).emit).toBe(true);
  });
  it("sends a bare row immediately when several matching rows were merged", () => {
    expect(mergeSighting({ ...bare("3560.91"), notes: "rows:6", confidence: 0.7 }, []).emit).toBe(true);
  });
  it("holds a single bare row until the same price is seen again", () => {
    const first = mergeSighting(bare("3560.91"), [], 0);
    expect(first.emit).toBe(false);
    const second = mergeSighting(bare("3561.10"), first.pending, 12_000);
    expect(second.emit).toBe(true);
  });
  it("does not confirm a one-digit misread as the same signal", () => {
    const first = mergeSighting(bare("3560.91"), [], 0);
    expect(mergeSighting(bare("3550.91"), first.pending, 12_000).emit).toBe(false);
  });
  it("forgets a sighting after 90 seconds", () => {
    const first = mergeSighting(bare("3560.91"), [], 0);
    expect(mergeSighting(bare("3560.95"), first.pending as PendingSighting[], 120_000).emit).toBe(false);
  });
});
