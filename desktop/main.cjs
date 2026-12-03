const { app, BrowserWindow, dialog, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const APP_HOST = "127.0.0.1";
const PRODUCTION_PORT = 41743;
const DEVELOPMENT_PORT = 41744;
const APP_ID = "com.squirrel.GoldSignalCopier.GoldSignalCopier";

let serverProcess;
let mainWindow;
let shuttingDown = false;

app.setAppUserModelId(APP_ID);
app.setPath("userData", path.join(app.getPath("appData"), "Gold Signal Copier"));

function runSquirrelCommand() {
  if (process.platform !== "win32") return false;
  const command = process.argv.find((arg) => arg.startsWith("--squirrel-"));
  if (!command) return false;

  const updateExe = path.resolve(path.dirname(process.execPath), "..", "Update.exe");
  const executable = path.basename(process.execPath);
  let args;

  if (command === "--squirrel-install" || command === "--squirrel-updated") {
    args = ["--createShortcut", executable];
  } else if (command === "--squirrel-uninstall") {
    args = ["--removeShortcut", executable];
  } else {
    app.quit();
    return true;
  }

  try {
    const updater = spawn(updateExe, args, { detached: true, stdio: "ignore", windowsHide: true });
    updater.unref();
  } catch (error) {
    console.error("Could not update the Start Menu shortcut", error);
  }

  app.quit();
  return true;
}

function parseEnvFile(contents) {
  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;

    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    values[match[1]] = value;
  }
  return values;
}

function readEnvFile(filePath) {
  try {
    return parseEnvFile(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function serverPaths() {
  if (app.isPackaged) {
    const resources = process.resourcesPath;
    return {
      outputDir: path.join(resources, ".output"),
      serverEntry: path.join(resources, ".output", "server", "index.mjs"),
    };
  }

  const projectRoot = path.resolve(__dirname, "..");
  return {
    projectRoot,
    outputDir: path.join(projectRoot, ".output"),
    serverEntry: path.join(projectRoot, ".output", "server", "index.mjs"),
    viteCli: path.join(projectRoot, "node_modules", "vite", "bin", "vite.js"),
  };
}

function ensureUserServerEnv() {
  const userDataDir = app.getPath("userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  const userEnvPath = path.join(userDataDir, "server.env");

  if (app.isPackaged && !fs.existsSync(userEnvPath)) {
    const examplePath = path.join(__dirname, "server.env.example");
    if (fs.existsSync(examplePath)) fs.copyFileSync(examplePath, userEnvPath);
  }

  return userEnvPath;
}

function safeWindowsEnv() {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function buildServerEnv(paths, port) {
  const userEnv = readEnvFile(ensureUserServerEnv());
  const projectEnv = app.isPackaged ? {} : readEnvFile(path.join(paths.projectRoot, ".env"));
  const env = {
    ...safeWindowsEnv(),
    HOST: APP_HOST,
    PORT: String(port),
    NODE_ENV: app.isPackaged ? "production" : "development",
    ELECTRON_RUN_AS_NODE: "1",
  };

  for (const key of [
    "OPENAI_API_KEY",
    "OPENAI_API_BASE",
    "TRANSCRIBE_MODEL",
    "VISION_MODEL",
    "TELEGRAM_BOT_TOKEN",
  ]) {
    const value = process.env[key] || userEnv[key] || projectEnv[key];
    if (value) env[key] = value;
  }
  return env;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, APP_HOST, () => probe.close(() => resolve(true)));
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(url) {
  const timeoutAt = Date.now() + 45_000;
  let lastError;

  while (Date.now() < timeoutAt) {
    if (serverProcess?.exitCode !== null && serverProcess?.exitCode !== undefined) {
      throw new Error(`Local app server exited with code ${serverProcess.exitCode}.`);
    }
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
      lastError = new Error(`Local app server returned HTTP ${response.status}.`);
    } catch (error) {
      lastError = error;
    }
    await wait(300);
  }

  throw new Error(`The local app server did not become ready in time.${lastError ? ` ${lastError.message}` : ""}`);
}

function startLocalServer(paths, port, serverEnv) {
  if (app.isPackaged) {
    if (!fs.existsSync(paths.serverEntry)) {
      throw new Error("The packaged server is missing. Rebuild the Windows installer with `bun run make:desktop`.");
    }
    serverProcess = spawn(process.execPath, [paths.serverEntry], {
      cwd: paths.outputDir,
      env: serverEnv,
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    if (!fs.existsSync(paths.viteCli)) {
      throw new Error("Project dependencies are not installed. Run `bun install --frozen-lockfile` first.");
    }
    serverProcess = spawn(
      process.execPath,
      [paths.viteCli, "dev", "--host", APP_HOST, "--port", String(port), "--strictPort"],
      { cwd: paths.projectRoot, env: serverEnv, stdio: "ignore", windowsHide: true },
    );
  }

  serverProcess.once("error", (error) => {
    console.error("Could not start the local app server", error);
  });
  serverProcess.once("exit", (code) => {
    if (!shuttingDown && app.isReady()) {
      dialog.showErrorBox("Gold Signal Copier stopped", `The local app server stopped unexpectedly (exit code ${code ?? "unknown"}).`);
      app.quit();
    }
  });
}

function createMainWindow(origin) {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "favicon.ico")
    : path.resolve(__dirname, "..", "public", "favicon.ico");
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1000,
    minHeight: 700,
    title: "Gold Signal Copier",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if (target.protocol === "https:" || target.protocol === "http:") {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 1200,
            height: 850,
            autoHideMenuBar: true,
            webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
          },
        };
      }
    } catch {
      // Deny malformed or unsupported window targets.
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    try {
      const target = new URL(targetUrl);
      if (target.origin === origin || target.protocol === "https:") return;
    } catch {
      // Deny malformed navigation targets.
    }
    event.preventDefault();
  });

  mainWindow.loadURL(origin);
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
}

async function startApp() {
  const paths = serverPaths();
  const port = app.isPackaged ? PRODUCTION_PORT : DEVELOPMENT_PORT;
  const origin = `http://${APP_HOST}:${port}`;

  if (!(await isPortFree(port))) {
    throw new Error(`Port ${port} is already in use. Close the other app using it and try again.`);
  }

  const serverEnv = buildServerEnv(paths, port);
  startLocalServer(paths, port, serverEnv);
  await waitForServer(origin);

  const appOrigin = new URL(origin).origin;
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    let requestingOrigin = "";
    try {
      requestingOrigin = new URL(webContents.getURL()).origin;
    } catch {
      // Reject permissions from invalid origins.
    }
    callback(requestingOrigin === appOrigin && ["media", "display-capture"].includes(permission));
  });

  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return requestingOrigin === appOrigin && ["media", "display-capture"].includes(permission);
  });

  createMainWindow(origin);
}

if (runSquirrelCommand()) {
  // Squirrel startup and uninstall events should not open the application window.
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => startApp()).catch((error) => {
    dialog.showErrorBox("Gold Signal Copier could not start", error instanceof Error ? error.message : String(error));
    app.quit();
  });

  app.on("before-quit", () => {
    shuttingDown = true;
    serverProcess?.kill();
  });

  app.on("window-all-closed", () => app.quit());
}
