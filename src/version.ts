import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// The installer writes .revision into every release; a clone or an unpacked archive has none.
export function versionLine(root: string = resolve(import.meta.dir, "..")): string {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return `agent-docker ${version} (${revision(root)})`;
}
function revision(root: string): string {
  try {
    const text = readFileSync(join(root, ".revision"), "utf8").trim();
    return /^[0-9a-f]{40}$/.test(text) ? text : "unknown";
  } catch { return "unknown"; }
}
