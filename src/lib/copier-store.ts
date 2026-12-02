import { supabase } from "@/integrations/supabase/client";

export type SavedSignal = {
  id: string;
  created_at: string;
  source_url: string | null;
  direction: "BUY" | "SELL";
  symbol: string;
  entry: string | null;
  stop_loss: string | null;
  take_profits: string[];
  confidence: number | null;
  quote: string | null;
  notes: string | null;
};

export type CloudSource = { id: string; url: string };
export type CloudSettings = { voice: boolean; vision: boolean; telegram_enabled: boolean };
export type CloudState = {
  settings: CloudSettings;
  sources: CloudSource[];
  chats: string[];
  webhooks: string[];
  signals: SavedSignal[];
};

// The generated types don't know the new tables yet (they're created in Lovable),
// so this small part is deliberately loosely typed until Lovable regenerates them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as unknown as { from: (table: string) => any };

const asBool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

export async function getUserId(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getUser();
    return data.user?.id ?? null;
  } catch {
    return null;
  }
}

/** Returns null when nobody is signed in or the tables don't exist yet — the UI keeps using localStorage. */
export async function loadCloudState(): Promise<CloudState | null> {
  const uid = await getUserId();
  if (!uid) return null;
  try {
    const [settingsRes, sourcesRes, destsRes, signalsRes] = await Promise.all([
      db.from("copier_settings").select("voice,vision,telegram_enabled").eq("user_id", uid).maybeSingle(),
      db.from("signal_sources").select("id,url,active").eq("user_id", uid).order("created_at").limit(100),
      db.from("signal_destinations").select("id,kind,target,active").eq("user_id", uid).order("created_at").limit(100),
      db
        .from("signals")
        .select("id,created_at,source_url,direction,symbol,entry,stop_loss,take_profits,confidence,quote,notes")
        .eq("user_id", uid)
        .order("created_at", { ascending: false })
        .limit(100),
    ]);
    if (settingsRes.error || sourcesRes.error || destsRes.error || signalsRes.error) return null;

    const destinations = (destsRes.data ?? []) as Array<{ kind?: unknown; target?: unknown }>;
    const sources = (sourcesRes.data ?? []) as Array<{ id?: unknown; url?: unknown }>;
    const signals = (signalsRes.data ?? []) as SavedSignal[];

    return {
      settings: {
        voice: asBool(settingsRes.data?.voice, true),
        vision: asBool(settingsRes.data?.vision, true),
        telegram_enabled: asBool(settingsRes.data?.telegram_enabled, false),
      },
      sources: sources
        .filter((s) => typeof s.id === "string" && typeof s.url === "string")
        .map((s) => ({ id: s.id as string, url: s.url as string })),
      chats: destinations.filter((d) => d.kind === "telegram" && typeof d.target === "string").map((d) => d.target as string),
      webhooks: destinations.filter((d) => d.kind === "webhook" && typeof d.target === "string").map((d) => d.target as string),
      signals: signals.filter((s) => !!s && typeof s.id === "string"),
    };
  } catch {
    return null;
  }
}

export async function saveCloudSettings(uid: string, settings: CloudSettings): Promise<void> {
  try {
    await db.from("copier_settings").upsert({ user_id: uid, ...settings, updated_at: new Date().toISOString() });
  } catch {
    /* offline / table missing — localStorage still holds the settings */
  }
}

export async function saveCloudSources(uid: string, sources: CloudSource[]): Promise<void> {
  try {
    await db.from("signal_sources").delete().eq("user_id", uid);
    if (sources.length) await db.from("signal_sources").insert(sources.map((s) => ({ id: s.id, user_id: uid, url: s.url })));
  } catch {
    /* keep working locally */
  }
}

export async function saveCloudDestinations(uid: string, chats: string[], webhooks: string[]): Promise<void> {
  try {
    await db.from("signal_destinations").delete().eq("user_id", uid);
    const rows = [
      ...chats.map((target) => ({ user_id: uid, kind: "telegram", target })),
      ...webhooks.map((target) => ({ user_id: uid, kind: "webhook", target })),
    ];
    if (rows.length) await db.from("signal_destinations").insert(rows);
  } catch {
    /* keep working locally */
  }
}

export async function saveCloudSignal(uid: string, signal: SavedSignal): Promise<void> {
  try {
    await db.from("signals").insert({ ...signal, user_id: uid });
  } catch {
    /* keep working locally */
  }
}

export async function removeCloudSignal(id: string): Promise<void> {
  try {
    await db.from("signals").delete().eq("id", id);
  } catch {
    /* keep working locally */
  }
}
