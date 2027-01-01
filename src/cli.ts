#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { environmentName, type Options } from "./model.ts";
import { hash, registry, names, sessionIdentity, sessionMembers, type Registry } from "./state.ts";
import { lockCommand } from "./macos.ts";
import { docker, dockerEnvironment, endpoint, imageEnvironments, foreignManaged, cacheGc } from "./docker.ts";
import { transaction, lease, type Transaction } from "./lifecycle.ts";
import { preview, type Finding } from "./retention.ts";
import { versionLine } from "./version.ts";

const cli = realpathSync(import.meta.path);
function parse(args: string[]): Options {
  const o: Options = { name: "", files: [], consumer: "", reuse: false, disposable: false, command: [], apply: false, json: false };
  while (args.length) {
    const a = args.shift()!;
    if (a === "--") { o.command = args; break; }
    if (a === "-f" || a === "--file") o.files.push(resolve(value(args, a)));
    else if (a === "--consumer") o.consumer = value(args, a);
    else if (a === "--reason") o.reason = value(args, a).trim();
    else if (a === "--lease") o.lease = value(args, a);
    else if (a === "--reuse") o.reuse = true;
    else if (a === "--disposable-volumes") o.disposable = true;
    else if (a === "--apply") o.apply = true;
    else if (a === "--json") o.json = true;
    else if (!a.startsWith("-") && !o.name) o.name = a;
    else throw new Error(`Unknown argument ${a}`);
  }
  o.name = environmentName(o.name || `wt-${hash(realpathSync(process.cwd())).slice(0, 16)}`);
  o.consumer ||= process.cwd();
  return o;
}
function value(args: string[], option: string): string { const v = args.shift(); if (!v || v.startsWith("--")) throw new Error(`Missing value for ${option}`); return v; }
async function locked(r: Registry, t: Transaction, nonblocking = false): Promise<unknown> {
  const file = join(r.dir, t.options.name + ".lock");
  const lock = process.platform === "darwin" ? lockCommand(file, nonblocking ? 0 : 900) : ["flock", "--exclusive", ...(nonblocking ? ["--nonblock", "--conflict-exit-code", "75"] : ["--wait", "900"]), "--close", file];
  const p = Bun.spawn([...lock, process.execPath, cli, "_tx", JSON.stringify({ ...t, daemon: r.daemon })], { env: { ...process.env, AGENT_DOCKER_LOCKED: "1", AGENT_DOCKER_ENDPOINT: endpoint() }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code === 75 && nonblocking) return { environment: t.options.name, busy: true };
  if (code !== 0) throw new Error(err.trim() || `Transaction failed (${code})`);
  if (err.trim()) console.error(err.trim());
  return JSON.parse(out);
}
function print(value: unknown): void { console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2)); }
async function run(r: Registry, o: Options): Promise<number> {
  if (!o.command.length) throw new Error("run requires -- COMMAND [ARGS...]");
  const l = lease(o.consumer, undefined, sessionIdentity());
  let signal = 0, command: ReturnType<typeof Bun.spawn> | undefined;
  function interrupted(name: NodeJS.Signals): void {
    const repeated = signal !== 0;
    signal ||= name === "SIGINT" ? 130 : 143;
    // A repeated signal force-kills a command that ignored the first one. Nothing else runs in the session until it exits.
    if (repeated && command?.exitCode !== null) return;
    let members: number[];
    try { members = sessionMembers(); } catch (error) {
      console.error(`Signalling only the command itself: ${error}`);
      members = command ? [command.pid] : [];
    }
    for (const pid of members) { try { process.kill(pid, repeated ? "SIGKILL" : name); } catch { /* exited */ } }
  }
  process.on("SIGINT", interrupted); process.on("SIGTERM", interrupted);
  let acquired = false, code = 1;
  try {
    await locked(r, { action: "acquire", options: o, lease: l });
    acquired = true;
    if (!signal) {
      command = Bun.spawn(o.command, { env: { ...dockerEnvironment(), AGENT_DOCKER_ENV: o.name, AGENT_DOCKER_LEASE: l.token, ...(process.platform === "darwin" ? { AGENT_DOCKER_ENDPOINT: endpoint() } : {}) }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      code = await command.exited;
    }
  } finally {
    if (acquired) {
      try { await locked(r, { action: "release", options: { ...o, lease: l.token } }); }
      catch (error) { console.error(`Cleanup incomplete, retained for GC: ${error}`); if (!code) code = 1; }
    }
  }
  return signal || code;
}
async function main(): Promise<number> {
  const [action = "help", ...args] = process.argv.slice(2);
  if (action === "help" || action === "--help") {
    console.log("agent-docker run [ENV] -f compose.yaml [--disposable-volumes] -- COMMAND...\nagent-docker run ENV --reuse -- COMMAND...\nagent-docker hold ENV -f compose.yaml --reason REASON\nagent-docker release ENV --lease TOKEN\nagent-docker status [ENV] [--json]\nagent-docker port ENV SERVICE PORT\nagent-docker gc [ENV] [--apply] [--json]\nagent-docker cache-gc [--apply]\nagent-docker --version"); return 0;
  }
  if (action === "version" || action === "--version") { console.log(versionLine()); return 0; }
  if (!["linux", "darwin"].includes(process.platform)) throw new Error("agent-docker requires Linux or macOS");
  if (action === "run") {
    // macOS has no setsid command; detached makes the child call setsid(2), and _run verifies it.
    const detached = process.platform === "darwin";
    const p = Bun.spawn([...(detached ? [] : ["setsid", "--wait"]), process.execPath, cli, "_run", ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit", detached });
    function forward(signal: NodeJS.Signals): void { try { process.kill(p.pid, signal); } catch { /* child exited */ } }
    process.on("SIGINT", forward); process.on("SIGTERM", forward);
    return await p.exited;
  }
  const daemon = await docker(["info", "--format", "{{.ID}}"]);
  if (action === "_tx") {
    if (process.env.AGENT_DOCKER_LOCKED !== "1") throw new Error("Internal transaction requires a lock");
    const t: Transaction & { daemon: string } = JSON.parse(args[0]); environmentName(t.options.name);
    // The lock belongs to the registry of that daemon.
    if (t.daemon !== daemon) throw new Error("Another Docker daemon answers now; refusing to change its environments without their lock");
    console.log(JSON.stringify(await transaction(registry(daemon), t))); return 0;
  }
  const r = registry(daemon);
  if (action === "port") {
    if (args.length !== 3) throw new Error("port requires ENV SERVICE PORT");
    const [name, service, number] = args;
    print(await locked(r, { action: "port", options: parse([name]), service, number })); return 0;
  }
  const o = parse([...args]);
  if (action === "_run") return run(r, o);
  if (action === "hold") {
    if (!o.reason) throw new Error("hold requires a nonempty --reason; use run for finite tests");
    print(await locked(r, { action: "acquire", options: o, lease: lease(o.consumer, o.reason) })); return 0;
  }
  if (action === "release") { print(await locked(r, { action: "release", options: o })); return 0; }
  if (action === "cache-gc") { print(await cacheGc(o.apply)); return 0; }
  if (action === "status" || action === "gc") {
    const everything = !args.some(a => !a.startsWith("--"));
    const selected = everything ? [...new Set([...names(r), ...(action === "gc" ? await imageEnvironments(r) : [])])] : [o.name];
    const table = everything && action === "gc" && !o.apply && !o.json, findings: Finding[] = [];
    let failed = false;
    for (const name of selected) {
      try {
        const result = await locked(r, { action, options: { ...o, name }, limit: everything }, action === "gc");
        if (table) findings.push(result as Finding); else print(result);
      } catch (error: any) { failed = true; findings.push({ environment: name, failed: true }); console.error(`${name}: ${error.message || error}`); }
    }
    if (table) print(preview(findings));
    if (everything) {
      const foreign = await foreignManaged(r);
      if (foreign.length) console.error(`Warning: ${foreign.length} managed resource(s) belong to other agent-docker installations and are never collected here:\n  ${foreign.join("\n  ")}`);
    }
    return failed ? 1 : 0;
  }
  throw new Error(`Unknown command ${action}`);
}
try { process.exitCode = await main(); } catch (error: any) { console.error(error.message || String(error)); process.exitCode = 1; }
