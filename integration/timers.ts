// Cleanup timers: systemd user units on Linux, launchd jobs on macOS. What belongs to the user stays: a file is replaced
// only while it equals the one of some release, and a timer that already exists keeps its enabled state.
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export type TimerContext = { home: string; release: string; releases: string; platform: "linux" | "darwin"; env: Record<string, string | undefined>; uid: number };

// Returns warnings; none of them fails the installation.
export function applyTimers(c: TimerContext): string[] {
  const reason = c.platform === "linux" ? noSystemd(c) : ["launchctl", "docker"].filter(name => !program(c, name)).map(name => `${name} is not in PATH`)[0];
  if (reason) return [`cleanup timers were not set up (${reason}); run "agent-docker gc --apply" by hand, and "bun ${c.home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later`];
  return c.platform === "linux" ? systemd(c) : launchd(c);
}

function noSystemd(c: TimerContext): string | undefined {
  // The units call sg by this path.
  const sg = c.env.AGENT_DOCKER_SG ?? "/usr/bin/sg";
  if (!program(c, "systemctl")) return "systemctl is not in PATH";
  if (call(c, ["systemctl", "--user", "show-environment"]).failed) return "systemctl --user does not answer";
  if (!program(c, "docker")) return "docker is not in PATH";
  if (!existsSync(sg)) return `${sg} is missing`;
  const groups = program(c, "id") ? call(c, ["id", "-nG"]) : undefined;
  if (!groups || groups.failed || !groups.output.split(/\s+/).includes("docker")) return "the user is not in the docker group";
}

function systemd(c: TimerContext): string[] {
  const files = place(c, "systemd", join(c.home, ".config/systemd/user"));
  const commands = [
    ...(files.some(file => file.change === "created" || file.change === "updated") ? [["systemctl", "--user", "daemon-reload"]] : []),
    ...files.filter(file => file.change === "created" && file.name.endsWith(".timer")).map(file => ["systemctl", "--user", "enable", "--now", file.name]),
  ];
  return [...edited(files), ...commands.flatMap(command => failure(c, command))];
}

function launchd(c: TimerContext): string[] {
  mkdirSync(join(c.home, "Library/Logs"), { recursive: true });
  const files = place(c, "launchd", join(c.home, "Library/LaunchAgents")), domain = `gui/${c.uid}`;
  return [...edited(files), ...files.flatMap(file => {
    const job = `${domain}/${file.name.replace(/\.plist$/, "")}`, load = ["launchctl", "bootstrap", domain, file.path];
    if (file.change === "created") return failure(c, load);
    // A job the user unloaded stays unloaded.
    if (file.change === "updated" && !call(c, ["launchctl", "print", job]).failed) return [...failure(c, ["launchctl", "bootout", job]), ...failure(c, load)];
    return [];
  })];
}

type Placed = { name: string; path: string; change: "created" | "updated" | "same" | "edited" };
function place(c: TimerContext, kind: "systemd" | "launchd", to: string): Placed[] {
  const from = join(c.release, "integration", kind);
  mkdirSync(to, { recursive: true });
  return readdirSync(from).sort().map(name => {
    const path = join(to, name), fresh = readFileSync(join(from, name)), present = existsSync(path) ? readFileSync(path) : undefined;
    if (present?.equals(fresh)) return { name, path, change: "same" };
    if (present && !readdirSync(c.releases).some(release => sameFile(join(c.releases, release, "integration", kind, name), present))) return { name, path, change: "edited" };
    // The rename replaces a link instead of writing through it; a link under the temporary name is removed itself.
    const temporary = `${path}.tmp`;
    rmSync(temporary, { force: true });
    copyFileSync(join(from, name), temporary, constants.COPYFILE_EXCL);
    renameSync(temporary, path);
    return { name, path, change: present ? "updated" : "created" };
  });
}
function sameFile(path: string, bytes: Buffer): boolean {
  try { return readFileSync(path).equals(bytes); } catch { return false; }
}
function edited(files: Placed[]): string[] { return files.filter(file => file.change === "edited").map(file => `${file.path} was edited and is left as is`); }

function program(c: TimerContext, name: string): string | null { return Bun.which(name, { PATH: c.env.PATH ?? "" }); }
function call(c: TimerContext, command: string[]): { failed: boolean; output: string } {
  const p = spawnSync(program(c, command[0])!, command.slice(1), { env: c.env, encoding: "utf8", timeout: 30_000 });
  return { failed: !!p.error || p.status !== 0, output: (p.error?.message || `${p.stderr}${p.stdout}`).trim().replace(/\s+/g, " ") };
}
function failure(c: TimerContext, command: string[]): string[] {
  const result = call(c, command);
  return result.failed ? [`"${command.join(" ")}" failed: ${result.output}`] : [];
}
