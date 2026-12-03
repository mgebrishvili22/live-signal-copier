# Live Signal Copier

Turns a live trading stream into structured, deduplicated signals.

The app captures a browser tab, slices it into short chunks, reads the chart with **OCR** and the commentary with **speech-to-text**, then asks a vision model to extract `entry`, `stop loss` and `take profit` levels. Valid signals are merged, deduplicated, and forwarded to **Telegram** or a **webhook** — and synced to the cloud if you sign in.

Built with **TanStack Start + React + TypeScript**, plus an **Electron** desktop build.

## Why it is interesting

Most "signal copier" tools are a single prompt around a screenshot. This one is a pipeline:

- **Cheap by design** — OCR and regex parsing run locally in the browser; the server only transcribes speech. No LLM call per chunk unless the cheap path fails.
- **Layout-independent price reading** — a dedicated right-hand price-axis strip is cropped and OCR'd separately, so the price range is recovered even when the chart layout changes.
- **Theme-aware OCR preprocessing** — dark terminals are inverted, light charts keep their text, so red/green/yellow labels survive binarisation.
- **Signal hygiene** — merging, duplicate detection, price-range validation, and confidence scoring before anything is forwarded.
- **Provider fallbacks** — hosted AI gateway first, then a local Ollama vision model, then a local OpenCode vision service, so the app still works without credits.

## Pipeline

```
tab capture (10s chunks)
        │
        ├── canvas frame ──► OCR prep ──► tesseract.js ──► regex parser
        │                                        └── price-axis strip
        │
        └── audio ──► speech-to-text (server)
                              │
                              ▼
                    vision / LLM analysis
                              │
                              ▼
              merge → validate → dedupe → confidence
                              │
                ┌─────────────┴─────────────┐
                ▼                           ▼
          Telegram bot                  Webhook
```

## Features

- Multi-source capture with per-source logs.
- Live transcript and topic detection ("trading talk" vs. chatter).
- Structured signals: direction, symbol, entry, stop loss, multiple take profits, quote, confidence, notes.
- Signal history with cloud sync (Supabase) and local storage fallback.
- Telegram chat detection and delivery, plus generic webhook delivery.
- Desktop app packaging (Electron + Forge) for always-on capture.
- Unit-tested signal parser (`signal-utils.test.ts`).

## Tech stack

| Layer | Technology |
| --- | --- |
| Framework | TanStack Start, TanStack Router, TanStack Query |
| UI | React, TypeScript, Tailwind CSS, shadcn/ui |
| Capture / OCR | Screen Capture API, Canvas, tesseract.js |
| AI | Vision + speech via server functions, Ollama fallback, OpenCode fallback |
| Backend | Supabase (auth, cloud state) |
| Delivery | Telegram Bot API, webhooks |
| Desktop | Electron, Electron Forge |
| Testing | Vitest |

## Getting started

```bash
bun install
bun run dev
```

With npm:

```bash
npm install
npm run dev
```

## Environment variables

Copy `.env.example` to `.env`:

```bash
SUPABASE_URL=
SUPABASE_PUBLISHABLE_KEY=
SUPABASE_SERVICE_ROLE_KEY=
OPENAI_API_KEY=
OPENAI_API_BASE=https://api.openai.com/v1
TRANSCRIBE_MODEL=whisper-1
VISION_MODEL=gpt-4o-mini
TELEGRAM_BOT_TOKEN=
OLLAMA_HOST=http://localhost:11434
OLLAMA_MODEL=llava:7b
OPENCODE_VISION=1
```

Everything except the Supabase keys is optional. `OPENAI_API_KEY` can point at any OpenAI-compatible
endpoint; without it the app falls back to a local Ollama model.

## Desktop build

```bash
bun run build:desktop
bun run make:desktop
```

See [`desktop/README.md`](desktop/README.md) for packaging details.

## Project structure

```
src/
  routes/index.tsx        capture UI and orchestration
  lib/
    signal-utils.ts       parsing, merging, dedupe, validation
    signals.functions.ts  server functions: transcribe, analyse, deliver
    copier-store.ts       cloud state (Supabase)
  components/             UI primitives and app shell
desktop/                  Electron wrapper and packaging
```

## Notes

- The app is a personal research tool for reading public streams. It is not financial advice.
- UI copy is in English; the codebase is fully typed and documented in English.
