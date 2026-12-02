CREATE TABLE public.signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  source_url text,
  direction text NOT NULL,
  symbol text NOT NULL DEFAULT 'XAUUSD',
  entry text,
  stop_loss text,
  take_profits text[] NOT NULL DEFAULT '{}',
  confidence numeric,
  quote text,
  notes text
);
GRANT SELECT, INSERT, DELETE ON public.signals TO anon, authenticated;
GRANT ALL ON public.signals TO service_role;
ALTER TABLE public.signals ENABLE ROW LEVEL SECURITY;
CREATE POLICY "public read" ON public.signals FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "public insert" ON public.signals FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "public delete" ON public.signals FOR DELETE TO anon, authenticated USING (true);