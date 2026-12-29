// macOS replacements for /proc, setsid and flock. Everything here fails closed: a consumer counts as dead only when
// the kernel proves it, and any missing answer is an error or a live consumer.
import { dlopen } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { type } from "node:os";
import type { Lease } from "./model.ts";

type Session = NonNullable<Lease["session"]>;

// lockf holds the lock itself and closes it in the child, like flock --close. -k keeps the file: unlinking it would
// let two processes lock different inodes. Exit code 75 means the lock was not acquired in time.
export function lockCommand(file: string, seconds: number): string[] { return ["lockf", "-k", "-t", String(seconds), file]; }

export function sessionIdentity(): Session {
  const self = processes().find(p => p.pid === process.pid)!;
  if (sessionOf(process.pid) !== process.pid) throw new Error("run must execute in its own process session");
  return { id: process.pid, start: started(self), boot: bootSession() };
}
export function sessionAlive(session: Session): boolean {
  if (bootSession() !== session.boot) return false;
  // Two clean scans in a row: one can miss a child forked while it was running by a process that has exited since.
  let clean = 0;
  for (let i = 0; i < 50; i++) {
    const found = scan(session);
    if (found === "live") return true;
    clean = found === "none" ? clean + 1 : 0;
    if (clean === 2) return false;
    if (found === "unsure") Bun.sleepSync(20);
  }
  return true;
}
export function sessionMembers(): number[] {
  return processes().map(p => p.pid).filter(pid => pid !== process.pid && sessionOf(pid) === process.pid);
}
function scan(session: Session): "live" | "none" | "unsure" {
  const all = processes(), running = all.filter(p => !p.state.startsWith("Z"));
  // XNU never gives out a PID while a session with that ID exists. A leader with another start time therefore proves
  // that the recorded session is gone. Start times of other members prove nothing: they follow wall clock changes.
  const leader = running.find(p => p.pid === session.id);
  if (leader && started(leader) !== session.start) return "none";
  const read = running.map(p => ({ ...p, session: sessionOf(p.pid) }));
  if (read.some(p => p.session === session.id)) return "live";
  // The group of the leader exists, but ps shows none of it: something is hidden or was forked meanwhile.
  if (!all.some(p => p.group === session.id) && groupExists(session.id)) return "unsure";
  // getsid(2) fails for a process that exits or has exited since the snapshot. It may have left a new child in the
  // session, unless its process group belongs to another one. A process that ps already shows exiting (E) could not
  // fork any more, so its children are in the snapshot; it may also stay in that state for as long as the Mac is up.
  const foreign = new Set(read.filter(p => p.session !== undefined).map(p => p.group));
  return read.some(p => p.session === undefined && !p.state.includes("E") && !foreign.has(p.group)) ? "unsure" : "none";
}

type Process = { pid: number; group: number; state: string; start: string };
function processes(): Process[] {
  // One keyword per -o: BSD ps takes everything after "=" as the header text. lstart follows the locale and time zone.
  const list = output("ps", ["-ax", "-o", "pid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart="]).split("\n").map(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/.exec(line);
    if (!fields) throw new Error(`Unexpected ps output: ${line}`);
    return { pid: Number(fields[1]), group: Number(fields[2]), state: fields[3], start: fields[4] };
  });
  // A sandbox may hide other processes instead of failing.
  if (![1, process.pid].every(pid => list.some(p => p.pid === pid)) || sessionOf(1) === undefined) throw new Error("Processes of this host are not visible; consumers cannot be verified from a sandbox");
  return list.filter(p => p.pid > 0); // getsid and kill treat 0 as the caller
}
function started(p: Process): string {
  const seconds = Date.parse(`${p.start} UTC`) / 1000;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error(`Unexpected ps start time: ${p.start}`);
  return String(seconds);
}
function bootSession(): string {
  const id = output("sysctl", ["-n", "kern.bootsessionuuid"]).toLowerCase();
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("Unexpected kern.bootsessionuuid; consumers cannot be verified");
  return id;
}
function output(command: string, args: string[]): string {
  const p = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, maxBuffer: Infinity });
  if (p.error || p.status !== 0) throw new Error(`${command} failed: ${p.error?.message || p.stderr}`);
  return p.stdout.trimEnd();
}
function groupExists(id: number): boolean {
  try { process.kill(-id, 0); return true; } catch (error: any) { return error.code !== "ESRCH"; }
}

let getsid: ((pid: number) => number) | undefined;
// ps prints 0 for the session on macOS, only getsid(2) knows it.
function sessionOf(pid: number): number | undefined {
  getsid ??= libc();
  const id = getsid(pid);
  return id === -1 ? undefined : id;
}
function libc(): (pid: number) => number {
  const symbols = { getsid: { args: ["i32"], returns: "i32" } } as const;
  // Tests run this file on Linux with process.platform replaced, so ask the kernel instead.
  return dlopen(type() === "Darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", symbols).symbols.getsid;
}

// There is no /var/run/docker.sock by default; Docker Desktop, OrbStack and Colima register a context instead.
export function dockerEndpoint(): string {
  const env = { ...process.env };
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT"]) delete env[key];
  const p = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8", env });
  if (p.error || p.status !== 0) throw new Error(`Cannot read the current Docker context: ${p.error?.message || p.stderr}`);
  return p.stdout.trim();
}
