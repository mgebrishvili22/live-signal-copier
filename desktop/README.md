# Gold Signal Copier for Windows

This folder packages the existing TanStack Start application as a Windows desktop app. The Squirrel.Windows installer adds a Start Menu shortcut and registers the app in Windows Installed Apps. The app runs its own local Node server and opens it in a locked-down Electron window.

The app opens directly without a sign-in or Google registration screen. Captured signal history is saved locally in this Windows user profile and does not sync across devices.

## Build the installer

From the project root, install the web app dependencies and the desktop packaging tools, then build:

```powershell
bun install --frozen-lockfile
npm --prefix desktop install
bun run make:desktop
```

The Windows installer is written under `desktop/out/v<version>/make/squirrel.windows/x64/` as `Gold Signal Copier Setup.exe`.

The build uses Nitro's `node-server` preset. It packages the `.output` server with Electron, so users do not need Node.js installed to run the app.

## Optional speech transcription and Telegram

On first launch, the app creates `%APPDATA%\Gold Signal Copier\server.env`. Put server-side integration credentials there and restart the app:

```dotenv
OPENAI_API_KEY=your-openai-compatible-key
OPENAI_API_BASE=https://api.openai.com/v1
TELEGRAM_BOT_TOKEN=your-bot-token-from-botfather
```

These values stay in the Windows user profile and are passed only to the local server process. They are not bundled into the installer or sent to browser code. Without `OPENAI_API_KEY`, on-screen OCR and signal parsing still work, but speech transcription is unavailable. Telegram also requires its bot token.

## Notes

- The app needs internet access for speech transcription, Telegram, and Tesseract language data.
- The installer is unsigned unless a Windows code-signing certificate is configured. Windows may show a publisher warning when installing an unsigned build.
