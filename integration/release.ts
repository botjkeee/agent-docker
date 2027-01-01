// Lays out ~/.local/share/agent-docker/{releases/<revision>,current,install.json} and the launcher. A release is
// published by one rename and chosen by one more, so a run killed at any point leaves a working agent-docker and the
// next run completes it. Old releases stay: processes started before an update finish on their own files.
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

export class Refusal extends Error {}

export type Paths = { base: string; releases: string; current: string; record: string; pending: string; lock: string; launcher: string; stateDirs: string[] };
export function paths(home: string, env: Record<string, string | undefined>): Paths {
  const base = join(home, ".local/share/agent-docker"), state = join(home, ".local/state/agent-docker");
  const other = env.AGENT_DOCKER_STATE_DIR ? resolve(env.AGENT_DOCKER_STATE_DIR) : state;
  return { base, releases: join(base, "releases"), current: join(base, "current"), record: join(base, "install.json"), pending: join(base, "timers.pending"), lock: join(base, "install.lock"), launcher: join(home, ".local/bin/agent-docker"), stateDirs: other === state ? [state] : [state, other] };
}

export type Source = { dir: string; revision: string; version: string; kind: "clone" | "archive" | "release" };
export function source(dir: string, revision: string | undefined): Source {
  const kind = existsSync(join(dir, ".git")) ? "clone" : existsSync(join(dir, ".revision")) ? "release" : "archive";
  if (kind === "clone" && run("git", ["-C", dir, "status", "--porcelain"]).length) throw new Refusal(`${dir} has uncommitted changes; a release is built from HEAD`);
  const found = kind === "clone" ? run("git", ["-C", dir, "rev-parse", "HEAD"]).toString().trim() : kind === "release" ? readFileSync(join(dir, ".revision"), "utf8").trim() : revision;
  if (!found) throw new Refusal("--revision is required outside a git clone and an installed release");
  if (!/^[0-9a-f]{40}$/.test(found)) throw new Refusal(`unexpected revision ${found} of ${dir}`);
  if (revision && revision !== found) throw new Refusal(`--revision ${revision} does not match ${found} of ${dir}`);
  const version: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Refusal(`unexpected version ${version} of ${dir}`);
  return { dir, revision: found, version, kind };
}

type Installed = { release: string; revision: string; version: string };
// Changes nothing: refuses paths the launcher cannot hold and a launcher or a layout this installer did not make, and
// says what is installed now.
export function inspect(p: Paths, s: Source, bun: string): Installed | undefined {
  if (!["linux", "darwin"].includes(process.platform)) throw new Refusal("agent-docker requires Linux or macOS");
  // sh would misread a quote, and the next run, which looks for the launcher's line, would not find one broken in two.
  if (/['\n]/.test(`${bun}${p.current}`)) throw new Refusal("a path with a single quote or a line break cannot be written into the launcher");
  const launcher = lstatSync(p.launcher, { throwIfNoEntry: false });
  if (launcher && !(launcher.isFile() && ours(p, readFileSync(p.launcher, "utf8")))) throw new Refusal(`${p.launcher} is not managed by this installer; update agent-docker the way it was installed`);
  // The launcher this run would write has to be one the next run takes for its own.
  if (launcherStale(p.launcher, launcherOf(p, bun)) && !ours(p, launcherOf(p, bun))) throw new Refusal(`bun runs as ${bun}, and a launcher is taken for this installer's only while it starts a program named bun or bun.exe; run the installer with such a bun`);
  if (!lstatSync(p.current, { throwIfNoEntry: false })) return;
  // Only a link can lead from its place next to releases into it, and only to a release.
  const release = real(p.current);
  if (!release || release !== releaseDir(p, basename(release))) throw new Refusal(`${p.current} does not lead to a release in ${p.releases}; this installation is not managed by this installer`);
  const version: string = JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version;
  if (newer(version, s.version)) throw new Refusal(`a newer version ${version} is installed; ${s.version} is not installed over it`);
  return { release, revision: basename(release), version };
}
// What a release is, for the link and for a directory found under the name of a new release alike: a directory right
// inside releases, named by the revision its .revision holds, whose src/cli.ts is a regular file reached through no
// link (of a directory bun would run the index.ts). Releases made before --version existed are releases too. Returns
// the real path.
function releaseDir(p: Paths, name: string): string | undefined {
  const dir = join(real(p.releases) ?? p.releases, name), cli = join(dir, "src/cli.ts");
  return /^[0-9a-f]{40}$/.test(name) && real(cli) === cli && lstatSync(cli).isFile() && heldRevision(dir) === name ? dir : undefined;
}
function heldRevision(dir: string): string | undefined {
  try { return readFileSync(join(dir, ".revision"), "utf8").trim(); } catch { return undefined; }
}
// The line a launcher starts the program with: exec <bun> <cli.ts> "$@", quoted or not, where <bun> is bun itself or
// a path to a file named bun or bun.exe (the npm package of Bun names it so on every system). The path in a comment
// or as the beginning of a longer name does not make a launcher ours, and neither does a launcher that hands the
// program to something else.
function launchLine(cli: string): RegExp {
  const name = "bun(?:\\.exe)?", bun = `(?:'(?:[^']*/)?${name}'|"(?:[^"]*/)?${name}"|(?:[^\\s'"]*/)?${name})`;
  return new RegExp(`^exec\\s+${bun}\\s+['"]?${cli.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"]?\\s+"\\$@"$`);
}
// Whether the text of a launcher has such a line.
function ours(p: Paths, launcher: string): boolean {
  const runs = launchLine(`${p.current}/src/cli.ts`);
  return launcher.split("\n").some(line => runs.test(line.trim()));
}
// The bun the launcher starts: process.execPath has its links resolved and may name a versioned directory an upgrade
// removes, so the entry of PATH that leads to the same file is preferred. "bun --bun run" puts a temporary bun-node-*
// directory with a link to bun first in PATH; that one does not last.
export function launcherBun(path: string, running: string): string {
  const lasting = path.split(":").filter(dir => !basename(dir).startsWith("bun-node-")).join(":"), found = Bun.which("bun", { PATH: lasting });
  return found && real(found) === real(running) ? found : running;
}
// What this installer writes.
function launcherOf(p: Paths, bun: string): string { return `#!/bin/sh\nexec '${bun}' '${p.current}/src/cli.ts' "$@"\n`; }

export type Outcome = { action: "installed" | "updated" | "unchanged"; revision: string; version: string };
// The caller holds the installation lock.
export function install(p: Paths, s: Source, bun: string): Outcome {
  const before = inspect(p, s, bun), release = join(p.releases, s.revision), changed = before?.revision !== s.revision;
  if (changed) {
    publish(p, s, bun, release);
    refuseLeases(p);
    const next = `${p.current}.next`;
    rmSync(next, { force: true }); // left by an interrupted run
    symlinkSync(release, next);
    renameSync(next, p.current);
  }
  const launcher = launcherOf(p, bun);
  if (launcherStale(p.launcher, launcher)) {
    mkdirSync(dirname(p.launcher), { recursive: true });
    atomic(p.launcher, launcher, 0o755);
  }
  const answer = said(p.launcher, ["--version"]);
  if (answer !== answerOf(s)) throw new Refusal(`${p.launcher} does not run the installed release (it answers "${answer}" instead of "${answerOf(s)}"); fix or remove it and re-run`);
  if (recordedRevision(p.record) !== s.revision) {
    atomic(p.record, JSON.stringify({ revision: s.revision, version: s.version, release, ...(before && changed ? { previousRelease: before.release } : {}), installed: new Date().toISOString() }, null, 2) + "\n", 0o600);
  }
  return { action: !before ? "installed" : changed ? "updated" : "unchanged", revision: s.revision, version: s.version };
}

// The tree is built next to its final name and renamed once it answers. What already lies under that name is never
// repaired or removed: it is taken only if it is a release and answers as this one, and nothing of it is run before
// it is known to be a release.
function publish(p: Paths, s: Source, bun: string, release: string): void {
  const expected = answerOf(s), present = lstatSync(release, { throwIfNoEntry: false });
  if (present && !(releaseDir(p, s.revision) && said(bun, [join(release, "src/cli.ts"), "--version"]) === expected)) throw new Refusal(`${release} is not a complete release of ${s.revision}; remove it and re-run`);
  mkdirSync(p.releases, { recursive: true, mode: 0o700 });
  // Only what an interrupted run of this installer left: nothing else in releases is ever removed.
  for (const left of readdirSync(p.releases).filter(name => /^\.staging-[0-9a-f]{40}-\d+$/.test(name))) rmSync(join(p.releases, left), { recursive: true, force: true });
  if (present) return;
  const staging = join(p.releases, `.staging-${s.revision}-${process.pid}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    if (s.kind === "clone") run("tar", ["-x", "-C", staging], run("git", ["-C", s.dir, "archive", s.revision]));
    else cpSync(s.dir, staging, { recursive: true, filter: path => ![".git", "node_modules", ".revision"].includes(basename(path)) });
    writeFileSync(join(staging, ".revision"), s.revision + "\n", { flag: "wx" }); // never through a link the tree brought along
    const answer = run(bun, [join(staging, "src/cli.ts"), "--version"]).toString().trim();
    if (answer !== expected) throw new Error(`the new release answers "${answer}" instead of "${expected}"`);
    renameSync(staging, release);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

// The state format may differ between versions, so the program is not replaced under an environment in use; the first
// installation looks too, for the state may be of a program installed another way.
// A registry is a directory in a state directory, a link to one too. Only what is not there is passed by.
function refuseLeases(p: Paths): void {
  for (const base of p.stateDirs) {
    const registries = children(base).filter(path => readable(path, () => statSync(path).isDirectory(), false));
    for (const file of [base, ...registries].flatMap(children).filter(path => path.endsWith(".json"))) {
      const leases = readable(file, () => JSON.parse(readFileSync(file, "utf8")).leases, []);
      if (!Array.isArray(leases)) throw new Refusal(`unreadable state in ${file}; installation deferred`);
      if (leases.length) throw new Refusal(`active lease in ${file}; installation deferred`);
    }
  }
}
function children(dir: string): string[] { return readable(dir, () => readdirSync(dir), []).map(name => join(dir, name)); }
function readable<T>(path: string, read: () => T, missing: T): T {
  try { return read(); } catch (error: any) {
    if (error.code === "ENOENT") return missing;
    throw new Refusal(`unreadable state in ${path}; installation deferred`);
  }
}

// Missing, or of the very form this installer writes, but for another bun. A launcher of any other form stays as it is.
function launcherStale(path: string, launcher: string): boolean {
  if (!existsSync(path)) return true;
  const present = readFileSync(path, "utf8");
  return present !== launcher && /^#!\/bin\/sh\nexec '[^']+' '[^']+' "\$@"\n$/.test(present);
}
// What --version of the release prints.
function answerOf(s: Source): string { return `agent-docker ${s.version} (${s.revision})`; }
function recordedRevision(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")).revision; } catch { return undefined; }
}
function newer(installed: string, offered: string): boolean {
  const a = installed.split(".").map(Number), b = offered.split(".").map(Number), i = a.findIndex((n, at) => n !== b[at]);
  return i >= 0 && a[i] > b[i];
}
function real(path: string): string | undefined { try { return realpathSync(path); } catch { return undefined; } }
// The temporary file gets a name no other file has and is created, never opened: next to the launcher and the units
// lie files of the user's, and none of them is removed or written through.
export function atomic(path: string, text: string, mode: number): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { flag: "wx" });
  chmodSync(temporary, mode); // a mode given on writing is cut by umask
  renameSync(temporary, path);
}
// What the command prints, or why it printed nothing.
function said(command: string, args: string[]): string {
  try { return run(command, args).toString().trim(); } catch (error: any) { return error.message.trim(); }
}
function run(command: string, args: string[], input?: Buffer): Buffer {
  const p = spawnSync(command, args, { input, timeout: 120_000, maxBuffer: Infinity });
  if (p.error || p.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${p.error?.message || p.stderr}`);
  return p.stdout;
}
