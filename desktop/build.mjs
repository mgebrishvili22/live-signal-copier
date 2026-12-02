import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(desktopDir, "..");
const require = createRequire(import.meta.url);
const viteEntry = require.resolve("vite");
const viteCli = path.resolve(path.dirname(viteEntry), "..", "..", "bin", "vite.js");

const result = spawnSync(process.execPath, [viteCli, "build"], {
  cwd: projectRoot,
  env: { ...process.env, NITRO_PRESET: "node-server" },
  stdio: "inherit",
});

if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

console.log("Desktop Node server build is ready in .output.");
