import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fakeMacos, useContext, command } from "./fake-macos.ts";
import { sessionAlive, sessionIdentity, sessionMembers, lockCommand, dockerEndpoint } from "../src/macos.ts";

// Calls the macOS code directly: on Linux with imitated commands, on a Mac with the real ones.
const linux = process.platform === "linux";
const root = mkdtempSync(join(tmpdir(), "agent-docker-macos-"));
const env = linux ? fakeMacos(join(root, "macos"), { ...process.env, AGENT_DOCKER_STATE_DIR: join(root, "state") }) : process.env;
const cli = resolve(import.meta.dir, "../src/cli.ts"), launchd = resolve(import.meta.dir, "../integration/launchd");
const path = env.PATH!, before = process.env.PATH;
process.env.PATH = path;
const pids: number[] = [];
afterEach(() => {
  process.env.PATH = path;
  for (const pid of pids.splice(0)) { try { process.kill(-pid, "SIGKILL"); } catch { /* exited */ } }
});
afterAll(() => { process.env.PATH = before; rmSync(root, { recursive: true, force: true }); });

async function until(check: () => boolean) {
  const start = Date.now();
  while (!check()) { if (Date.now() - start > 5000) throw new Error("Timed out"); await Bun.sleep(20); }
}
// A session whose leader reports its own identity and leaves one child behind.
async function session() {
  const file = join(root, randomUUID());
  const script = `const{sessionIdentity,sessionMembers}=await import(${JSON.stringify(resolve(import.meta.dir, "../src/macos.ts"))});const c=Bun.spawn(["sleep","60"]);await Bun.write(${JSON.stringify(file + ".tmp")},JSON.stringify({session:sessionIdentity(),child:c.pid,members:sessionMembers()}));require("node:fs").renameSync(${JSON.stringify(file + ".tmp")},${JSON.stringify(file)});setInterval(()=>{},1000)`;
  const leader = Bun.spawn([process.execPath, "-e", script], { env: { ...env, PATH: path }, detached: true, stderr: "inherit" });
  pids.push(leader.pid);
  await until(() => existsSync(file));
  return { leader, ...JSON.parse(readFileSync(file, "utf8")) as { session: ReturnType<typeof sessionIdentity>; child: number; members: number[] } };
}
function sessionBoot() { return spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", env: { ...env, PATH: path } }).stdout.trim().toLowerCase(); }
function fakeCommand(name: string, script: string) {
  const bin = join(root, randomUUID());
  mkdirSync(bin); command(bin, name, script);
  process.env.PATH = `${bin}:${path}`;
}

test("a session lives until its last process exits, even without the leader", async () => {
  const s = await session();
  expect(s.session.id).toBe(s.leader.pid);
  expect(Math.abs(Number(s.session.start) * 1000 - Date.now())).toBeLessThan(20_000);
  expect(s.session.boot).toMatch(/^[a-f0-9-]{36}$/);
  expect(s.members).toEqual([s.child]);
  expect(sessionAlive(s.session)).toBe(true);
  s.leader.kill("SIGKILL"); await s.leader.exited;
  expect(sessionAlive(s.session)).toBe(true);
  // The wall clock was set back after the start: the child must not look older than its session.
  expect(sessionAlive({ ...s.session, start: String(Number(s.session.start) + 86_400) })).toBe(true);
  process.kill(s.child, "SIGKILL");
  await until(() => !sessionAlive(s.session));
});

test("a reused session ID and a reboot are recognised", async () => {
  const s = await session();
  expect(sessionAlive({ ...s.session, start: String(Number(s.session.start) - 60) })).toBe(false);
  expect(sessionAlive({ ...s.session, boot: randomUUID() })).toBe(false);
});

test("a process outside its own session cannot become a consumer", () => {
  const p = spawnSync(process.execPath, [cli, "_run", "never", "-f", "none.yaml", "--", "true"], { env, encoding: "utf8" });
  expect(p.status).toBe(1);
  expect(p.stderr).toContain("own process session");
});

test("start times do not depend on the user's locale and time zone", async () => {
  const s = await session(), saved = { TZ: process.env.TZ, LC_ALL: process.env.LC_ALL };
  try {
    Object.assign(process.env, { TZ: "Asia/Tokyo", LC_ALL: "ru_RU.UTF-8" });
    expect(sessionAlive(s.session)).toBe(true);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("unverifiable consumers are an error, never dead", () => {
  const gone = { id: 999_999_999, start: "1", boot: sessionBoot() };
  expect(sessionAlive(gone)).toBe(false);
  const line = (pid: number) => `echo '${pid} S Tue Dec  1 10:00:00 2026'`;
  for (const [name, script, message] of [
    ["ps", "exit 1", "ps failed"],
    ["ps", "exit 0", "Unexpected ps output"],
    ["ps", `${line(1)}; ${line(process.pid)}; echo garbage`, "Unexpected ps output"],
    ["ps", line(1), "not visible"],
    ["ps", line(process.pid), "not visible"],
    ["ps", `${line(process.pid)}; ${line(gone.id)}`, "not visible"],
    ["ps", `${line(1)}; ${line(process.pid)}; echo '${gone.id} S yesterday'`, "Unexpected ps start time"],
    ["ps", `${line(1)}; ${line(process.pid)}; echo '${gone.id} S Thu Jan  1 00:00:00 1970'`, "Unexpected ps start time"],
    ["sysctl", "exit 1", "sysctl failed"],
    ["sysctl", `echo ${gone.boot}-${gone.boot}`, "Unexpected kern.bootsessionuuid"],
    ["sysctl", `echo x${gone.boot}`, "Unexpected kern.bootsessionuuid"],
    ["sysctl", `echo ${gone.boot}x`, "Unexpected kern.bootsessionuuid"],
    ["sysctl", "exit 0", "Unexpected kern.bootsessionuuid"],
  ]) {
    fakeCommand(name, script);
    expect(() => sessionAlive(gone), `${name}: ${script}`).toThrow(message);
  }
});

test("a child forked during the first scan keeps its session alive, zombies do not", async () => {
  const s = await session(), marker = join(root, randomUUID());
  const others = [1, process.pid].map(pid => `echo '${pid} S Tue Dec  1 10:00:00 2026'`).join("; ");
  s.leader.kill("SIGKILL"); await s.leader.exited;
  fakeCommand("ps", `${others}; [ -e ${marker} ] && echo '${s.child} S Tue Dec  1 10:00:00 2026'; touch ${marker}`);
  expect(sessionAlive(s.session)).toBe(true);
  fakeCommand("ps", `${others}; echo '${s.child} Z+ Tue Dec  1 10:00:00 2026'`);
  expect(sessionAlive(s.session)).toBe(false);
});

test("an existing process whose session cannot be read counts as a live consumer", () => {
  const boot = sessionBoot(), line = (pid: number) => `echo '${pid} S Tue Dec  1 10:00:00 2026'`;
  // getsid(2) rejects this PID, and the existence check answers with an error other than "no such process".
  const unreadable = 3_000_000_000;
  let code: string | undefined;
  try { process.kill(unreadable, 0); } catch (error: any) { code = error.code; }
  expect(code).not.toBe("ESRCH");
  fakeCommand("ps", [1, process.pid, unreadable].map(line).join("; "));
  expect(sessionAlive({ id: 999_999_999, start: "1", boot })).toBe(true);
  // An exited process is not evidence of anything.
  fakeCommand("ps", [1, process.pid, 999_999_998].map(line).join("; "));
  expect(sessionAlive({ id: 999_999_999, start: "1", boot })).toBe(false);
});

test("an unrelated process caught while exiting does not keep a finished session alive", () => {
  const session = { id: 999_999_999, start: "1", boot: sessionBoot() }, unreadable = 3_000_000_000;
  const line = (pid: number, state = "S") => `echo '${pid} ${state} Tue Dec  1 10:00:00 2026'`;
  // The first snapshot still shows it running; the next one shows a zombie or nothing.
  for (const later of [line(unreadable, "Z"), "true"]) {
    const marker = join(root, randomUUID());
    fakeCommand("ps", `${line(1)}; ${line(process.pid)}; if [ -e ${marker} ]; then ${later}; else ${line(unreadable)}; touch ${marker}; fi`);
    expect(sessionAlive(session)).toBe(false);
  }
});

test("a child of a process caught while exiting keeps the session alive", async () => {
  const s = await session(), marker = join(root, randomUUID());
  s.leader.kill("SIGKILL"); await s.leader.exited;
  const line = (pid: number) => `echo '${pid} S Tue Dec  1 10:00:00 2026'`;
  // Snapshots: unreadable parent, nothing yet, then its child.
  fakeCommand("ps", `echo >> ${marker}; ${line(1)}; ${line(process.pid)}; case $(wc -l < ${marker} | tr -d ' ') in 1) ${line(3_000_000_000)};; 2) ;; *) ${line(s.child)};; esac`);
  expect(sessionAlive(s.session)).toBe(true);
});

test("a real unreaped zombie listed as running does not keep a finished session alive", async () => {
  const file = join(root, randomUUID()), marker = file + ".seen";
  // The parent never calls wait. On macOS getsid(2) fails for the zombie while kill(pid, 0) succeeds.
  const parent = Bun.spawn(["perl", "-e", 'my $p = fork; exit 0 unless $p; open(my $f, ">", $ARGV[0]); print $f $p; close $f; sleep 60', file], { detached: true });
  pids.push(parent.pid);
  await until(() => existsSync(file) && readFileSync(file, "utf8") !== "");
  const zombie = Number(readFileSync(file, "utf8"));
  await until(() => spawnSync("ps", ["-o", "stat=", "-p", String(zombie)], { encoding: "utf8" }).stdout.trim().startsWith("Z"));
  const real = Bun.which("ps", { PATH: path });
  fakeCommand("ps", `if [ -e ${marker} ]; then exec ${real} "$@"; fi; touch ${marker}; for p in 1 ${process.pid} ${zombie}; do echo "$p S Tue Dec  1 10:00:00 2026"; done`);
  expect(sessionAlive({ id: 999_999_999, start: "1", boot: sessionBoot() })).toBe(false);
});

test("ps always runs with a fixed locale and time zone", () => {
  fakeCommand("ps", `[ "$LC_ALL" = C ] && [ "$TZ" = UTC0 ] || exit 1; ${[1, process.pid].map(pid => `echo '${pid} S Tue Dec  1 10:00:00 2026'`).join("; ")}`);
  expect(sessionMembers()).toEqual([]);
});

test("the socket comes from the selected Docker context, not from the environment", () => {
  const saved = { ...process.env };
  try {
    if (linux) process.env.DOCKER_CONFIG = env.DOCKER_CONFIG;
    const selected = dockerEndpoint();
    expect(selected).toMatch(/^unix:\/\/\/\S+$/);
    if (linux) expect(selected).toBe(`unix://${join(root, "macos/docker.sock")}`);
    process.env.DOCKER_HOST = "tcp://192.0.2.1:2376";
    expect(dockerEndpoint()).toBe(selected);
    delete process.env.DOCKER_HOST; process.env.DOCKER_CONTEXT = "missing";
    expect(dockerEndpoint()).toBe(selected);
    fakeCommand("docker", "echo broken config >&2; exit 1");
    expect(() => dockerEndpoint()).toThrow("Cannot read the current Docker context: broken config");
  } finally {
    for (const key of ["DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT"]) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
});

test("the kernel process is never a member to signal", () => {
  fakeCommand("ps", [0, 1, process.pid].map(pid => `echo '${pid} S Tue Dec  1 10:00:00 2026'`).join("; "));
  expect(sessionMembers()).toEqual([]);
});

test("the lock excludes others, reports a conflict as 75, and is not inherited", async () => {
  const file = join(root, "test.lock"), pidFile = join(root, "background");
  const attempt = (seconds: number, ...run: string[]) => { const [name, ...args] = [...lockCommand(file, seconds), ...run]; return spawnSync(name, args, { env: { ...env, PATH: path }, stdio: "ignore" }).status; };
  const [name, ...args] = lockCommand(file, 0);
  const holder = Bun.spawn([name, ...args, "sh", "-c", `echo > ${file}.held; sleep 1`], { env: { ...env, PATH: path } });
  await until(() => existsSync(file + ".held"));
  expect(attempt(0, "true")).toBe(75);
  expect(attempt(10, "sh", "-c", "exit 7")).toBe(7);
  expect(await holder.exited).toBe(0);
  // A background process left by the command must not keep the lock.
  expect(attempt(0, "sh", "-c", `sleep 60 & echo $! > ${pidFile}`)).toBe(0);
  try { expect(attempt(0, "true")).toBe(0); } finally { process.kill(Number(readFileSync(pidFile, "utf8"))); }
  expect(existsSync(file)).toBe(true);
});

test.skipIf(!linux)("a remote Docker context is refused before it is contacted", () => {
  for (const host of ["tcp://192.0.2.1:2376", "ssh://nobody@192.0.2.1"]) {
    const remote = fakeMacos(join(root, randomUUID()), { ...process.env, PATH: before, AGENT_DOCKER_STATE_DIR: join(root, "remote") });
    useContext(remote, "remote", host);
    for (const args of [["status"], ["gc", "--apply"], ["run", "e", "--reuse", "--", "true"]]) {
      const p = spawnSync(process.execPath, [cli, ...args], { env: remote, encoding: "utf8", timeout: 10_000 });
      expect(p.status).toBe(1);
      expect(p.stderr).toContain(`${host} is not a local unix socket`);
    }
  }
});

test.skipIf(!linux)("switching the Docker context during a run does not lose its environment", () => {
  const own = fakeMacos(join(root, "switch"), { ...process.env, PATH: before, AGENT_DOCKER_STATE_DIR: join(root, "switch-state") });
  const name = `switch-${randomUUID().slice(0, 8)}`, file = join(root, "compose.json");
  writeFileSync(file, JSON.stringify({ services: { web: { image: "python:3.14-alpine", init: true, command: ["sleep", "600"], network_mode: "none" } } }));
  const call = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: own, encoding: "utf8", timeout: 60_000 });
  try {
    const p = call("run", name, "-f", file, "--disposable-volumes", "--", "sh", "-c", "docker context create remote --docker host=tcp://192.0.2.1:2376 && docker context use remote");
    expect(p.status, p.stderr).toBe(0);
    expect(call("status").status).toBe(1);
    spawnSync("docker", ["context", "use", "local"], { env: own });
    expect(JSON.parse(call("status", name, "--json").stdout).phase).toBe("idle");
  } finally {
    const containers = spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=ad-${name}`], { env: { ...process.env, PATH: before }, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    if (containers.length) spawnSync("docker", ["rm", "-f", ...containers], { env: { ...process.env, PATH: before } });
  }
});

test.each(["gc", "cache-gc"])("the launchd job for %s finds the launcher and keeps only the last log", action => {
  const home = join(root, `home ${action}`), log = join(home, "Library/Logs", `agent-docker-${action}.log`);
  mkdirSync(join(home, ".local/bin"), { recursive: true }); mkdirSync(join(home, "Library/Logs"), { recursive: true });
  command(join(home, ".local/bin"), "agent-docker", 'echo "ran $*"');
  const plist = readFileSync(join(launchd, `dev.datalouna.agent-docker.${action}.plist`), "utf8");
  const [shell, option, script] = [...plist.matchAll(/^    <string>(.*)<\/string>$/gm)].map(m => m[1].replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  // Detached like a launchd job, which owns its process group; launchd itself ends the rest of the group.
  for (let i = 0; i < 2; i++) {
    const p = Bun.spawnSync([shell, option, script.replace("sleep 900", "sleep 1")], { env: { HOME: home }, detached: true } as any);
    expect(p.exitCode).toBe(0);
  }
  expect(readFileSync(log, "utf8")).toBe(`ran ${action} --apply\n`);
});

test("a hung launchd job is ended together with its children", async () => {
  const home = join(root, "home-hung"), pid = join(home, "pid");
  mkdirSync(join(home, ".local/bin"), { recursive: true }); mkdirSync(join(home, "Library/Logs"), { recursive: true });
  command(join(home, ".local/bin"), "agent-docker", 'sleep 60 & echo $! > "$HOME/pid"; wait');
  const script = /^    <string>(exec .*)<\/string>$/m.exec(readFileSync(join(launchd, "dev.datalouna.agent-docker.gc.plist"), "utf8"))![1].replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const p = Bun.spawn(["/bin/sh", "-c", script.replace("sleep 900", "sleep 1")], { env: { HOME: home }, detached: true });
  pids.push(p.pid);
  expect(await p.exited).not.toBe(0);
  const child = Number(readFileSync(pid, "utf8"));
  await until(() => { try { process.kill(child, 0); return false; } catch { return true; } });
});
