#!/usr/bin/env bun
// Installs or updates agent-docker from the tree this file lies in: a git clone, an unpacked archive or an installed
// release, then sets up the cleanup timers. One lock covers the whole run, and a second installer refuses at once.
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Refusal, inspect, install, launcherBun, paths, source } from "../integration/release.ts";
import { applyTimers } from "../integration/timers.ts";
import { lockCommand } from "../src/macos.ts";

function main(): number {
  const args = process.argv.slice(2), locked = args[0] === "_locked", [option, revision, ...rest] = locked ? args.slice(1) : args;
  if (rest.length || (option !== undefined && !(option === "--revision" && /^[0-9a-f]{40}$/.test(revision ?? "")))) throw new Refusal("usage: bun scripts/install.ts [--revision <40 hex digits>]");
  const home = homedir(), p = paths(home, process.env), s = source(resolve(import.meta.dir, ".."), revision), bun = launcherBun(process.env.PATH ?? "", process.execPath);
  if (!locked) {
    inspect(p, s, bun); // refuse before the first change, which is the lock file
    // The lock command would create the file a dangling link leads to.
    if (lstatSync(p.lock, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Refusal(`${p.lock} is a link; remove it and re-run`);
    mkdirSync(p.base, { recursive: true, mode: 0o700 });
    const lock = process.platform === "darwin" ? lockCommand(p.lock, 0) : ["flock", "--exclusive", "--nonblock", "--conflict-exit-code", "75", "--close", p.lock];
    const child = spawnSync(lock[0], [...lock.slice(1), process.execPath, import.meta.path, "_locked", ...args], { stdio: "inherit" });
    if (child.error) throw child.error;
    if (child.status === 75) throw new Refusal("another agent-docker installation is running");
    return child.status ?? 1;
  }
  const o = install(p, s, bun);
  const warnings = applyTimers({ home, release: join(p.releases, o.revision), releases: p.releases, pending: p.pending, platform: process.platform as "linux" | "darwin", env: process.env, uid: process.getuid!() });
  console.log(`${o.action} ${o.revision} (${o.version})`);
  for (const warning of warnings) console.log(`warning: ${warning}`);
  return 0;
}
try { process.exitCode = main(); } catch (error: any) { console.error(error.message || String(error)); process.exitCode = 1; }
