import { mkdirSync, chmodSync, existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, linkSync, readdirSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { environmentName, type Manifest, type Lease, type Runtime } from "./model.ts";
import * as macos from "./macos.ts";

export function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
export function privateDir(path: string): void { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); }
export function atomic(path: string, data: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}
export function registry(daemon: string) {
  const base = resolve(process.env.AGENT_DOCKER_STATE_DIR || join(homedir(), ".local/state/agent-docker"));
  privateDir(base);
  const identity = join(base, "installation");
  if (!existsSync(identity)) {
    const temp = `${identity}.${randomUUID()}`;
    writeFileSync(temp, randomUUID(), { mode: 0o600 });
    try { linkSync(temp, identity); } catch (error: any) { if (error.code !== "EEXIST") throw error; } finally { unlinkSync(temp); }
  }
  const installation = readFileSync(identity, "utf8").trim();
  if (!uuid(installation) || !daemon.trim()) throw new Error("Invalid installation/daemon identity; refusing Docker changes");
  const dir = join(base, hash(daemon).slice(0, 20));
  privateDir(dir);
  return { base, dir, installation, daemon };
}
export type Registry = ReturnType<typeof registry>;
export function statePath(r: Registry, name: string): string { return join(r.dir, environmentName(name) + ".json"); }
export function load(r: Registry, name: string): Manifest | undefined {
  const path = statePath(r, name);
  if (!existsSync(path)) return;
  let m: Manifest;
  try { m = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`Corrupt state for ${name}; refusing Docker changes`); }
  if ((m as any)?.version === 1) m = { ...m, version: 2, disposable: false, needsRepair: true };
  if (!m || m.version !== 2 || m.name !== name || m.project !== `ad-${name}` || m.installation !== r.installation || m.daemon !== r.daemon || !["starting", "ready", "stopping", "idle", "cleanup"].includes(m.phase) || !/^[a-f0-9]{64}$/.test(m.hash) || typeof m.mutable !== "boolean" || typeof m.disposable !== "boolean" || !validDate(m.created) || !Array.isArray(m.leases) || m.leases.some(l => !validLease(l)) || new Set(m.leases.map(l => l.token)).size !== m.leases.length || (m.idleSince !== undefined && !validDate(m.idleSince)) || (m.phase === "idle" && (!validDate(m.idleSince) || m.leases.length > 0)) || (m.phase === "stopping" && m.leases.length > 0) || (m.needsRepair !== undefined && typeof m.needsRepair !== "boolean") || (m.runtime !== undefined && !validRuntime(m.runtime))) {
    throw new Error(`Invalid state for ${name}; refusing Docker changes`);
  }
  return m;
}
function uuid(v: unknown): boolean { return typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v); }
function validDate(v: unknown): boolean { return typeof v === "string" && Number.isFinite(Date.parse(v)); }
function validRuntime(r: Runtime): boolean {
  return !!r && Array.isArray(r.order) && r.order.every(s => typeof s === "string" && !!s) && new Set(r.order).size === r.order.length && Array.isArray(r.completed) && r.completed.every(s => r.order.includes(s)) && Array.isArray(r.containers) && r.containers.length > 0 && r.containers.every(c => c && /^[a-f0-9]{64}$/.test(c.id) && r.order.includes(c.service)) && new Set(r.containers.map(c => c.id)).size === r.containers.length && Array.isArray(r.acceptedImages) && r.acceptedImages.length > 0 && r.acceptedImages.every(id => /^sha256:[a-f0-9]{64}$/.test(id));
}
function validLease(l: Lease): boolean {
  if (!l || !uuid(l.token) || typeof l.consumer !== "string" || !l.consumer.trim() || !validDate(l.created)) return false;
  if (l.reason !== undefined) return typeof l.reason === "string" && !!l.reason.trim() && l.session === undefined;
  return !!l.session && Number.isSafeInteger(l.session.id) && l.session.id > 1 && typeof l.session.start === "string" && /^[1-9][0-9]*$/.test(l.session.start) && uuid(l.session.boot);
}
export function save(r: Registry, m: Manifest): void { atomic(statePath(r, m.name), m); }
export function forget(r: Registry, name: string): void { unlinkSync(statePath(r, name)); }
export function names(r: Registry): string[] {
  return readdirSync(r.dir).filter(f => f.endsWith(".json")).flatMap(f => {
    try { return [environmentName(f.slice(0, -5))]; } catch { console.error(`Ignoring unexpected state file ${f}`); return []; }
  });
}
// Unreadable state is skipped here; the locked transaction of that environment reports it.
export function manifests(r: Registry): Manifest[] {
  return readdirSync(r.dir).filter(f => f.endsWith(".json")).flatMap(f => { try { return load(r, f.slice(0, -5)) ?? []; } catch { return []; } });
}
function processStat(pid: string) {
  const text = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { pid: Number(pid), name: text.slice(text.indexOf("(") + 1, text.lastIndexOf(")")), state: fields[0], session: Number(fields[3]), start: fields[19] };
}
function processes() {
  return readdirSync("/proc").filter(p => /^\d+$/.test(p)).flatMap(pid => {
    try { return [processStat(pid)]; } catch (error: any) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; return []; }
  });
}
// Session IDs recorded inside a sandbox are invisible to GC outside it, which would stop a live consumer. So everything
// runs in the PID namespace of the Docker daemon: the initial one, or that of a system container (Incus, LXC) that runs
// Docker itself. macOS has no PID namespaces.
export function dockerPidNamespace(): boolean { return process.platform === "darwin" || initialPidNamespace() || dockerdVisible(); }
// PROC_PID_INIT_INO: the kernel's fixed inode of the initial PID namespace.
function initialPidNamespace(): boolean { return readlinkSync("/proc/self/ns/pid") === "pid:[4026531836]"; }
function dockerdVisible(): boolean {
  // A sandbox may keep /proc of the outer namespace, where this process has another PID.
  return readlinkSync("/proc/self") === String(process.pid) && processes().some(p => p.name === "dockerd");
}
function bootId(): string { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); }
// Restarting a system container reuses PIDs but keeps boot_id, so the start of its init tells the runs apart.
function boot(): string {
  const id = bootId();
  return initialPidNamespace() ? id : hash(`${id} ${processStat("1").start}`).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
}
export function sessionIdentity(): NonNullable<Lease["session"]> {
  if (process.platform === "darwin") return macos.sessionIdentity();
  if (!dockerPidNamespace()) throw new Error("run must execute in the PID namespace of the Docker daemon; a sandboxed consumer cannot be protected by GC");
  const self = processStat(String(process.pid));
  if (self.session !== process.pid) throw new Error("run must execute in its own Linux process session");
  return { id: self.session, start: self.start, boot: boot() };
}
function sessionProcesses(id: number) { return processes().filter(p => p.session === id); }
export function alive(lease: Lease): boolean {
  if (lease.reason) return true;
  const session = lease.session!;
  if (process.platform === "darwin") return macos.sessionAlive(session);
  // A sandbox on an ordinary host may ask about a session that the host recorded with the raw boot_id.
  if (session.boot !== bootId() && session.boot !== boot()) return false;
  return sessionProcesses(session.id).some(p => p.state !== "Z" && p.state !== "X" && BigInt(p.start) >= BigInt(session.start));
}
export function sessionMembers(): number[] {
  if (process.platform === "darwin") return macos.sessionMembers();
  return sessionProcesses(process.pid).map(p => p.pid).filter(pid => pid !== process.pid);
}
