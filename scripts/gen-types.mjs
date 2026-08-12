import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src", "generated");
mkdirSync(outDir, { recursive: true });

const input = join(root, "openapi", "inpost-mobile.yml");
const output = join(outDir, "inpost-mobile.ts");
const result = spawnSync("npx", ["openapi-typescript", input, "-o", output], {
  stdio: "inherit",
  cwd: root,
  shell: process.platform === "win32",
});
if (result.status !== 0) process.exit(result.status ?? 1);
console.log("Generated src/generated/inpost-mobile.ts");
