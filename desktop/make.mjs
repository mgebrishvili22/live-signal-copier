import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(desktopDir, "..");
const node = process.execPath;

function run(args, cwd) {
  const result = spawnSync(node, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run([path.join(desktopDir, "build.mjs")], projectRoot);
const forgePackageDir = path.join(desktopDir, "node_modules", "@electron-forge", "cli");
const forgePackage = JSON.parse(readFileSync(path.join(forgePackageDir, "package.json"), "utf8"));
const forgeBin = typeof forgePackage.bin === "string" ? forgePackage.bin : forgePackage.bin["electron-forge"];
run([path.join(forgePackageDir, forgeBin), "make"], desktopDir);
