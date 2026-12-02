const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const electronPackage = JSON.parse(fs.readFileSync(path.join(__dirname, "node_modules", "electron", "package.json"), "utf8"));
const electronZipName = `electron-v${electronPackage.version}-win32-x64.zip`;
const electronCacheRoot =
  process.env.electron_config_cache ||
  process.env.ELECTRON_CONFIG_CACHE ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "electron", "Cache");
let cachedElectronZipDir;

if (fs.existsSync(electronCacheRoot)) {
  for (const entry of fs.readdirSync(electronCacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidateDir = path.join(electronCacheRoot, entry.name);
    if (fs.existsSync(path.join(candidateDir, electronZipName))) {
      cachedElectronZipDir = candidateDir;
      break;
    }
  }
}

module.exports = {
  outDir: path.join(__dirname, "out", `v${JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version}`),
  packagerConfig: {
    name: "GoldSignalCopier",
    executableName: "GoldSignalCopier",
    asar: true,
    icon: path.join(projectRoot, "public", "favicon.ico"),
    extraResource: [path.join(projectRoot, ".output"), path.join(projectRoot, "public", "favicon.ico")],
    ...(cachedElectronZipDir ? { electronZipDir: cachedElectronZipDir } : {}),
  },
  makers: [
    {
      name: "@electron-forge/maker-squirrel",
      config: {
        name: "GoldSignalCopier",
        authors: "Gold Signal Copier",
        description: "Gold Signal Copier desktop app",
        setupExe: "Gold Signal Copier Setup.exe",
        setupIcon: path.join(projectRoot, "public", "favicon.ico"),
      },
    },
  ],
};
