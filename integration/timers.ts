// Cleanup timers: systemd user units on Linux, launchd jobs on macOS. What belongs to the user stays: a file is replaced
// only while it equals the one of some release, and a timer that already exists keeps its enabled state. A timer is
// switched on when its file is created. A run first decides, by reading only, what it will do, then writes the names
// it will switch on into timers.pending, and only then places the files: a name waits there until its timer is on, so
// the next run completes a run that was cut short at any point or whose command failed.
import { accessSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { atomic } from "./release.ts";

export type TimerContext = { home: string; release: string; releases: string; pending: string; platform: "linux" | "darwin"; env: Record<string, string | undefined>; uid: number };

// Returns warnings; nothing here fails the installation.
export function applyTimers(c: TimerContext): string[] {
  try {
    const reason = c.platform === "linux" ? noSystemd(c) : noLaunchd(c);
    return reason ? [skipped(c, reason)] : c.platform === "linux" ? systemd(c) : launchd(c);
  } catch (error: any) { return [skipped(c, error.message || String(error))]; }
}
function skipped(c: TimerContext, reason: string): string {
  return `cleanup timers were not set up (${reason}); run "agent-docker gc --apply" by hand, and "bun ${c.home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later`;
}

function noSystemd(c: TimerContext): string | undefined {
  // Under a manager that may not write to the socket of Docker the units go through sg, and sg hands
  // "%h/.local/bin/agent-docker …" to a shell as one line: only a home path of letters, digits and the signs no shell
  // reads its own way arrives there as it is.
  if (/[^\p{L}\p{N}\/._+,:=@%-]/u.test(c.home)) return "the units cannot pass this home path to sg";
  if (!program(c, "systemctl")) return "systemctl is not in PATH";
  const manager = call(c, ["systemctl", "--user", "show-environment"]);
  if (manager.failed) return "systemctl --user does not answer";
  const environment = manager.output.split("\n");
  // The manager switches a timer on by its name and reads it from its own home: under another HOME, a temporary one
  // for example, that would be a timer this run did not place.
  const home = environment.find(line => line.startsWith("HOME="))?.slice("HOME=".length);
  if (home !== undefined && real(home) !== real(c.home)) return "systemd of the user works in another home directory";
  // The units go to ~/.config/systemd/user, and a manager with its own XDG_CONFIG_HOME reads them from there instead.
  const config = environment.find(line => line.startsWith("XDG_CONFIG_HOME="))?.slice("XDG_CONFIG_HOME=".length);
  if (config !== undefined && real(config) !== real(join(c.home, ".config"))) return "systemd reads user units from another directory: XDG_CONFIG_HOME is set for it";
  if (!program(c, "docker")) return "docker is not in PATH";
  // The units reach Docker through its socket, which lets in root, the docker group and whoever else may write to it.
  // The socket of a Docker that is not running may be missing, so the group is enough without it.
  const socket = c.env.AGENT_DOCKER_SOCKET ?? "/var/run/docker.sock";
  if (c.uid === 0 || writable(socket)) return;
  const groups = program(c, "id") ? call(c, ["id", "-nG"]) : undefined;
  if (!groups || groups.failed || !groups.output.split(/\s+/).includes("docker")) return `the user may not write to ${socket} and is not in the docker group`;
}
function noLaunchd(c: TimerContext): string | undefined {
  const missing = ["launchctl", "docker", "dscacheutil"].find(name => !program(c, name));
  if (missing) return `${missing} is not in PATH`;
  // launchd knows a job by its label alone, whatever HOME is: under another HOME this run would unload the user's own
  // job and load one from there.
  const account = call(c, ["dscacheutil", "-q", "user", "-a", "uid", String(c.uid)]).output.split("\n");
  const home = account.find(line => line.startsWith("dir: "))?.slice("dir: ".length);
  if (home === undefined) return "dscacheutil does not name the home directory of the user";
  if (real(home) !== real(c.home)) return "launchd of the user works in another home directory";
}
function writable(path: string): boolean { try { accessSync(path, constants.W_OK); return true; } catch { return false; } }
function real(path: string): string { try { return realpathSync(path); } catch { return resolve(path); } }

function systemd(c: TimerContext): string[] {
  const to = join(c.home, ".config/systemd/user"), files = survey(c, "systemd", to), wanted = due(c, files.filter(file => file.name.endsWith(".timer")));
  // A timer and its service are one pair: next to a service of the user's the timer would start the user's command on
  // a schedule, so it is neither created nor switched on. It stays missing, and a missing timer is set up by the run
  // that finds the service the installer's again.
  const held = wanted.filter(timer => usersService(files, timer)), timers = wanted.filter(timer => !held.includes(timer));
  setPending(c, timers.map(file => file.name));
  place(c, "systemd", to, files.filter(file => !(file.change === "created" && held.includes(file))));
  // On every run: one that failed after updated units would never be repeated by a run that finds the files the same.
  const reload = failure(c, ["systemctl", "--user", "daemon-reload"]);
  return [
    ...edited(files),
    ...held.map(timer => `${timer.name} was not set up: ${usersService(files, timer)!.path} was edited`),
    ...reload,
    ...timers.flatMap(file => switchOn(c, file, [["systemctl", "--user", "enable", "--now", file.name]])),
  ];
}
function usersService(files: Unit[], timer: Unit): Unit | undefined {
  return files.find(file => file.change === "edited" && file.name === timer.name.replace(/\.timer$/, ".service"));
}

function launchd(c: TimerContext): string[] {
  const to = join(c.home, "Library/LaunchAgents"), files = survey(c, "launchd", to), domain = `gui/${c.uid}`, wanted = due(c, files);
  const plans = files.flatMap((file): { file: Unit; commands: string[][]; left?: string }[] => {
    const job = `${domain}/${file.name.replace(/\.plist$/, "")}`, load = ["launchctl", "bootstrap", domain, file.path];
    if (file.change === "created") return [{ file, commands: [load] }];
    if (file.change !== "updated" && !wanted.includes(file)) return [];
    // A loaded job is loaded anew, and one this installer unloaded is wanted. Any other job that print does not show
    // stays unloaded: the user unloaded it, or print itself failed, which cannot be told apart. The run says so.
    if (!call(c, ["launchctl", "print", job]).failed) return [{ file, commands: [["launchctl", "bootout", job], load] }];
    if (wanted.includes(file)) return [{ file, commands: [load] }];
    return [{ file, commands: [], left: `${file.path} was updated; its job is not loaded and is left so ("${load.join(" ")}" loads it)` }];
  });
  setPending(c, plans.filter(plan => !plan.left).map(plan => plan.file.name));
  mkdirSync(join(c.home, "Library/Logs"), { recursive: true });
  place(c, "launchd", to, files);
  return [...edited(files), ...plans.flatMap(plan => plan.left ? [plan.left] : switchOn(c, plan.file, plan.commands))];
}

// What has to be switched on whatever its state is: created now, or named by a run that did not get that far.
function due(c: TimerContext, files: Unit[]): Unit[] {
  const names = pending(c);
  return files.filter(file => file.change === "created" || (file.change !== "edited" && names.includes(file.name)));
}
// Only a missing file and one that holds no list name nothing. A file that cannot be read may name timers that wait:
// taken for empty, it would be removed with them.
function pending(c: TimerContext): string[] {
  try { const names: unknown = JSON.parse(readFileSync(c.pending, "utf8")); return Array.isArray(names) ? names : []; }
  catch (error: any) { if (error.code === "ENOENT" || error instanceof SyntaxError) return []; throw error; }
}
// Written before the first file is placed: if that fails, the run has changed nothing and the next one starts over.
function setPending(c: TimerContext, names: string[]): void {
  if (names.length) atomic(c.pending, JSON.stringify(names) + "\n", 0o600); else rmSync(c.pending, { force: true });
}
// The last command is the one that switches the timer on: once it succeeds, the name leaves timers.pending.
function switchOn(c: TimerContext, file: Unit, commands: string[][]): string[] {
  const failures = commands.map(command => failure(c, command));
  if (!failures.at(-1)!.length) setPending(c, pending(c).filter(name => name !== file.name));
  return failures.flat();
}

type Unit = { name: string; path: string; change: "created" | "updated" | "same" | "edited" };
// Reads only: what placing would do with every unit of the release. A unit is a regular file of the installer's own
// kind, reached through no link: whatever else lies in that directory, as what Finder leaves in an unpacked archive,
// is passed by.
function survey(c: TimerContext, kind: "systemd" | "launchd", to: string): Unit[] {
  const from = join(realpathSync(c.release), "integration", kind), releases = realpathSync(c.releases), own = kind === "systemd" ? /\.(service|timer)$/ : /\.plist$/;
  return readdirSync(from).sort().filter(name => own.test(name) && plain(join(from, name))).map(name => {
    const path = join(to, name), found = lstatSync(path, { throwIfNoEntry: false });
    // "systemctl --user edit" leaves the file as it is and writes into <file>.d: such a unit is the user's, and it
    // stays so while anything lies there, with or without the file.
    if (kind === "systemd" && entries(`${path}.d`).length) return { name, path, change: "edited" };
    if (!found) return { name, path, change: "created" };
    // A link, a dangling one too, is the user's.
    if (found.isSymbolicLink()) return { name, path, change: "edited" };
    const present = readFileSync(path);
    if (present.equals(readFileSync(join(from, name)))) return { name, path, change: "same" };
    // A released file lies in releases/<revision> and is reached through no link: a copy the user keeps next to the
    // releases and a link to the user's own file are not one.
    const released = readdirSync(releases).some(release => /^[0-9a-f]{40}$/.test(release) && sameFile(join(releases, release, "integration", kind, name), present));
    return { name, path, change: released ? "updated" : "edited" };
  });
}
function place(c: TimerContext, kind: "systemd" | "launchd", to: string, files: Unit[]): void {
  mkdirSync(to, { recursive: true });
  for (const file of files.filter(file => file.change === "created" || file.change === "updated")) {
    const temporary = `${file.path}.${randomUUID()}.tmp`; // a name no file of the user's has
    copyFileSync(join(c.release, "integration", kind, file.name), temporary, constants.COPYFILE_EXCL);
    renameSync(temporary, file.path);
  }
}
// Only a directory that is not there holds nothing. One that cannot be read may hold an edit of the user's.
function entries(directory: string): string[] {
  try { return readdirSync(directory); } catch (error: any) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return []; throw error; }
}
function sameFile(path: string, bytes: Buffer): boolean {
  try { return plain(path) && readFileSync(path).equals(bytes); } catch { return false; }
}
// A regular file reached through no link.
function plain(path: string): boolean {
  try { return realpathSync(path) === path && lstatSync(path).isFile(); } catch { return false; }
}
function edited(files: Unit[]): string[] { return files.filter(file => file.change === "edited").map(file => `${file.path} was edited and is left as is`); }

function program(c: TimerContext, name: string): string | null { return Bun.which(name, { PATH: c.env.PATH ?? "" }); }
function call(c: TimerContext, command: string[]): { failed: boolean; output: string } {
  const p = spawnSync(program(c, command[0])!, command.slice(1), { env: c.env, encoding: "utf8", timeout: 30_000 });
  return { failed: !!p.error || p.status !== 0, output: (p.error?.message || `${p.stderr}${p.stdout}`).trim() };
}
function failure(c: TimerContext, command: string[]): string[] {
  const result = call(c, command);
  // The caller reads the warnings line by line out of a bounded output: what a command said is kept short.
  return result.failed ? [`"${command.join(" ")}" failed: ${result.output.replace(/\s+/g, " ").slice(0, 500)}`] : [];
}
