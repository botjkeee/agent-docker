import { mkdirSync, rmdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";

export type MaintenanceOptions = { launcher: string; entrypoints: string[]; timeoutMs?: number };
export async function withMaintenance<T>(options: MaintenanceOptions, action: () => Promise<T>): Promise<T> {
  const lock = options.launcher + ".maintenance.lock";
  mkdirSync(lock, { mode: 0o700 });
  try {
    const original = readFileSync(options.launcher, "utf8"), mode = statSync(options.launcher).mode & 0o777;
    atomicLauncher(options.launcher, "#!/bin/sh\nprintf '%s\\n' 'agent-docker is being upgraded; retry shortly' >&2\nexit 75\n", mode);
    try {
      const deadline = Date.now() + (options.timeoutMs ?? 60_000);
      const entrypoints = new Set([options.launcher, ...options.entrypoints]);
      let emptyScans = 0;
      while (emptyScans < 2) {
        const busy = oldProcesses(entrypoints);
        emptyScans = busy.length ? 0 : emptyScans + 1;
        if (emptyScans >= 2) break;
        if (Date.now() >= deadline) throw new Error(`Old agent-docker processes are still active (${busy.join(",")}); upgrade deferred`);
        await Bun.sleep(50);
      }
      return await action();
    } finally { atomicLauncher(options.launcher, original, mode); }
  } finally { rmdirSync(lock); }
}
function atomicLauncher(path: string, text: string, mode: number): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode }); renameSync(temp, path);
}
function oldProcesses(entrypoints: Set<string>): string[] {
  const result: string[] = [];
  for (const pid of readdirSync("/proc").filter(p => /^\d+$/.test(p) && p !== String(process.pid))) {
    try {
      if (statSync(`/proc/${pid}`).uid !== process.getuid!()) continue;
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (args.some(arg => entrypoints.has(arg))) result.push(pid);
    } catch (error: any) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
  }
  return result;
}
