import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fakeMacos } from "./fake-macos.ts";
import { endpoint } from "../src/docker.ts";

const root = mkdtempSync(join(tmpdir(), "agent-docker-e2e-"));
const state = join(root, "state");
const cli = resolve(import.meta.dir, "../src/cli.ts");
const id = randomUUID().slice(0, 8);
const mac = process.platform === "darwin";
const real = { ...process.env, AGENT_DOCKER_STATE_DIR: state };
const env = process.env.FAKE_MACOS ? fakeMacos(join(root, "macos"), real) : real;
const host = endpoint();
const children: ReturnType<typeof Bun.spawn>[] = [];
const foreignContainers: string[] = [];
const retainedVolumes: string[] = [];
const testImageTags: string[] = [];

function docker(...args: string[]) {
  const p = spawnSync("docker", ["--host", host, ...args], { encoding: "utf8", timeout: 30_000 });
  if (p.status !== 0) throw new Error(p.stderr || p.stdout);
  return p.stdout.trim();
}

function call(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 120_000 });
}

async function waitFor(check: () => boolean, description: string, timeout = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out: ${description}`);
}

// Own /28 subnets: the suite must not use up the address pools shared with other work on this host.
let subnets = Math.floor(Math.random() * 4096);
// OrbStack itself uses a part of 198.19.0.0/16.
function subnet() { const block = subnets++ % 4096; return `198.${mac ? 18 : 19}.${block >> 4}.${(block & 15) * 16}/28`; }

function fixture(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "compose.json");
  writeFileSync(file, JSON.stringify({
    services: { web: {
      image: "python:3.14-alpine", init: true,
      command: ["python", "-m", "http.server", "8080"],
      ports: ["127.0.0.1::8080"],
      volumes: ["data:/data"], working_dir: "/data",
      healthcheck: { test: ["CMD", "python", "-c", "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080')"], interval: "1s", timeout: "2s", retries: 20 }
    } }, volumes: { data: {} }, networks: { default: { ipam: { config: [{ subnet: subnet() }] } } }
  }));
  return { dir, file, name: `${name}-${id}` };
}

function start(name: string, marker: string, finish: string, args: string[]) {
  const script = "const f=require('node:fs');f.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{if(f.existsSync(process.argv[2]))process.exit(0)},100)";
  const p = Bun.spawn([process.execPath, cli, "run", name, ...args, "--", process.execPath, "-e", script, marker, finish], { env, stdout: "pipe", stderr: "pipe" });
  children.push(p);
  return p;
}

function ownedContainers(name: string) {
  return docker("ps", "-aq", "--filter", `label=com.docker.compose.project=ad-${name}`).split("\n").filter(Boolean);
}

async function healthy(name: string) {
  const result = call("port", name, "web", "8080");
  expect(result.status, result.stderr).toBe(0);
  const response = await fetch(`http://${result.stdout.trim()}`);
  expect(response.status).toBe(200);
}

beforeAll(() => { docker("info", "--format", "{{.ID}}"); });

function status(name: string) {
  const p = call("status", name, "--json");
  if (p.status !== 0) throw new Error(p.stderr);
  return JSON.parse(p.stdout);
}
function hold(f: ReturnType<typeof fixture>, more: string[] = []) {
  const p = call("hold", f.name, "-f", f.file, "--reason", "E2E manual inspection", ...more);
  if (p.status !== 0) throw new Error(p.stderr);
  return JSON.parse(p.stdout).lease as string;
}
async function ready(p: ReturnType<typeof start>, marker: string) {
  await waitFor(() => existsSync(marker) || p.exitCode !== null, "consumer startup");
  if (!existsSync(marker)) throw new Error(await new Response(p.stderr).text());
}
function stateFile(name: string) {
  for (const entry of readdirSync(state, { withFileTypes: true })) {
    const path = join(state, entry.name, name + ".json");
    if (entry.isDirectory() && existsSync(path)) return path;
  }
  throw new Error("Missing manifest");
}
function expire(name: string) {
  const path = stateFile(name), m = JSON.parse(readFileSync(path, "utf8"));
  m.idleSince = new Date(Date.now() - 72 * 3600_000 - 1000).toISOString();
  writeFileSync(path, JSON.stringify(m));
  const result = call("gc", name, "--apply");
  expect(result.status, result.stderr).toBe(0);
}
function stopped(name: string) {
  const containers = ownedContainers(name);
  expect(containers.length).toBeGreaterThan(0);
  for (const id of containers) expect(JSON.parse(docker("inspect", id))[0].State.Running).toBe(false);
  expect(status(name).phase).toBe("idle");
}

afterAll(async () => {
  for (const container of foreignContainers) {
    try { docker("rm", "-f", container); } catch { /* already removed */ }
  }
  if (existsSync(state)) for (const entry of readdirSync(state, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of readdirSync(join(state, entry.name)).filter(f => f.endsWith(".json"))) {
      try {
        const m = JSON.parse(readFileSync(join(state, entry.name, file), "utf8"));
        for (const l of m.leases || []) if (l.session) { try { process.kill(-l.session.id, "SIGKILL"); } catch {} }
      } catch { /* corruption test */ }
    }
  }
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  await Bun.sleep(300);
  // Only this run's installation; other work on the host may create and remove managed resources meanwhile.
  if (existsSync(join(state, "installation"))) {
    const own = ["--filter", `label=dev.datalouna.agent-docker.installation=${readFileSync(join(state, "installation"), "utf8").trim()}`];
    const list = (...args: string[]) => [...new Set(docker(...args, ...own).split("\n").filter(Boolean))];
    for (const container of list("ps", "-aq")) docker("rm", "-f", container);
    for (const network of list("network", "ls", "-q")) docker("network", "rm", network);
    for (const volume of list("volume", "ls", "-q")) docker("volume", "rm", volume);
    for (const image of list("image", "ls", "--format", "{{.Repository}}:{{.Tag}}")) { try { docker("image", "rm", image); } catch { /* used by a foreign tag test */ } }
  }
  for (const volume of retainedVolumes) { try { docker("volume", "rm", volume); } catch { /* already removed */ } }
  for (const tag of testImageTags) { try { docker("image", "rm", tag); } catch {} }
  rmSync(root, { recursive: true, force: true });
});

test("finishing branch A keeps a shared service alive until branch B finishes", async () => {
  const f = fixture("shared");
  const aReady = join(f.dir, "a.ready"), aDone = join(f.dir, "a.done");
  const bReady = join(f.dir, "b.ready"), bDone = join(f.dir, "b.done");
  const a = start(f.name, aReady, aDone, ["--consumer", "branch-a", "-f", f.file, "--disposable-volumes"]);
  await waitFor(() => existsSync(aReady) || a.exitCode !== null, "branch A startup");
  if (a.exitCode !== null) throw new Error(`Expected branch A to stay running: ${await new Response(a.stderr).text()}`);
  const original = ownedContainers(f.name);
  expect(original.length).toBe(1);
  const b = start(f.name, bReady, bDone, ["--consumer", "branch-b", "--reuse"]);
  await waitFor(() => existsSync(bReady) || b.exitCode !== null, "branch B startup");
  expect(existsSync(bReady)).toBe(true);
  writeFileSync(aDone, "done");
  expect(await a.exited).toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  await healthy(f.name);
  writeFileSync(bDone, "done");
  expect(await b.exited).toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toEqual([]);
  const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=ad-${f.name}`);
  expect(volumes).toBe("");
}, 120_000);

test("simultaneous first consumers create one service and both leases", async () => {
  const f = fixture("parallel");
  const a = start(f.name, join(f.dir, "a"), join(f.dir, "adone"), ["-f", f.file, "--disposable-volumes"]);
  const b = start(f.name, join(f.dir, "b"), join(f.dir, "bdone"), ["-f", f.file, "--disposable-volumes"]);
  await Promise.all([ready(a, join(f.dir, "a")), ready(b, join(f.dir, "b"))]);
  expect(ownedContainers(f.name)).toHaveLength(1);
  expect(status(f.name).leases).toHaveLength(2);
  writeFileSync(join(f.dir, "adone"), "");
  expect(await a.exited).toBe(0);
  await healthy(f.name);
  writeFileSync(join(f.dir, "bdone"), "");
  expect(await b.exited).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("last release racing with a new acquire leaves the new consumer healthy", async () => {
  const f = fixture("race");
  const token = hold(f, ["--disposable-volumes"]);
  const release = Bun.spawn([process.execPath, cli, "release", f.name, "--lease", token], { env, stdout: "pipe", stderr: "pipe" });
  const b = start(f.name, join(f.dir, "b"), join(f.dir, "done"), ["-f", f.file, "--disposable-volumes"]);
  await ready(b, join(f.dir, "b"));
  expect(await release.exited).toBe(0);
  await healthy(f.name);
  expect(status(f.name).leases).toHaveLength(1);
  writeFileSync(join(f.dir, "done"), "");
  expect(await b.exited).toBe(0);
}, 120_000);

test("failed test exit status survives automatic stop and eventual teardown", () => {
  const f = fixture("failure");
  const p = call("run", f.name, "-f", f.file, "--disposable-volumes", "--", process.execPath, "-e", "process.exit(7)");
  expect(p.status, p.stderr).toBe(7);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("SIGTERM ends the finite command and releases its environment", async () => {
  const f = fixture("signal");
  const a = start(f.name, join(f.dir, "ready"), join(f.dir, "done"), ["-f", f.file, "--disposable-volumes"]);
  await ready(a, join(f.dir, "ready"));
  a.kill("SIGTERM");
  await waitFor(() => a.exitCode !== null, "signal cleanup", 15_000);
  expect(a.exitCode).toBe(143);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("Ctrl+C in a terminal ends the command and releases its environment", async () => {
  const f = fixture("terminal"), marker = join(f.dir, "ready");
  const script = "require('node:fs').writeFileSync(process.argv[1],'');setInterval(()=>{},1000)";
  const p = Bun.spawn([process.execPath, cli, "run", f.name, "-f", f.file, "--disposable-volumes", "--", process.execPath, "-e", script, marker], { env, terminal: { data() {} } });
  children.push(p);
  await waitFor(() => existsSync(marker) || p.exitCode !== null, "consumer startup");
  p.terminal!.write("\x03");
  await waitFor(() => p.exitCode !== null, "interrupt cleanup", 15_000);
  expect(p.exitCode).toBe(130);
  stopped(f.name);
  expire(f.name);
}, 120_000);

test("a repeated signal force-kills a command that ignored the first one", async () => {
  const f = fixture("stubborn");
  const marker = join(f.dir, "ready");
  const script = "const f=require('node:fs');process.on('SIGTERM',()=>{});f.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)";
  const a = Bun.spawn([process.execPath, cli, "run", f.name, "-f", f.file, "--disposable-volumes", "--", process.execPath, "-e", script, marker], { env, stdout: "pipe", stderr: "pipe" });
  children.push(a);
  await ready(a, marker);
  a.kill("SIGTERM");
  await Bun.sleep(1500);
  expect(a.exitCode).toBeNull();
  a.kill("SIGTERM");
  await waitFor(() => a.exitCode !== null, "forced cleanup", 15_000);
  expect(a.exitCode).toBe(143);
  expect(() => process.kill(Number(readFileSync(marker, "utf8")), 0)).toThrow();
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("an unexpected registry file does not block GC of the other environments", () => {
  const f = fixture("stray");
  const token = hold(f, ["--disposable-volumes"]);
  const stray = join(resolve(stateFile(f.name), ".."), "Not-Valid.json");
  writeFileSync(stray, "{}");
  try {
    const result = call("gc", "--apply");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Not-Valid.json");
    expect(status(f.name).leases).toHaveLength(1);
  } finally { rmSync(stray, { force: true }); }
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expire(f.name);
}, 120_000);

test("status warns about managed resources of another installation", () => {
  const name = `e2e-foreign-${id}`;
  const labels = ["--label", "dev.datalouna.agent-docker.managed=true", "--label", "dev.datalouna.agent-docker.installation=00000000-0000-4000-8000-000000000000", "--label", `dev.datalouna.agent-docker.environment=${name}`];
  const sentinel = docker("create", "--name", name, ...labels, "--label", "dev.datalouna.agent-docker.kind=container", "python:3.14-alpine", "true");
  foreignContainers.push(sentinel);
  docker("network", "create", ...labels, `${name}_net`);
  try {
    const p = call("status");
    expect(p.status, p.stderr).toBe(0);
    expect(p.stderr).toContain(`container ${name}`);
    expect(p.stderr).toContain(`network ${name}_net`);
  } finally { docker("network", "rm", `${name}_net`); docker("rm", sentinel); }
}, 120_000);

test("GC retains a killed controller's living child and reclaims after child exits", async () => {
  const f = fixture("orphan");
  const a = start(f.name, join(f.dir, "ready"), join(f.dir, "done"), ["-f", f.file, "--disposable-volumes"]);
  await ready(a, join(f.dir, "ready"));
  const sid = status(f.name).leases[0].session.id;
  process.kill(sid, "SIGKILL");
  expect(call("gc", f.name, "--apply").status).toBe(0);
  expect(status(f.name).leases[0].alive).toBe(true);
  await healthy(f.name);
  writeFileSync(join(f.dir, "done"), "");
  await waitFor(() => !status(f.name).leases[0].alive, "orphan child exits");
  const p = call("gc", f.name, "--apply");
  expect(p.status, p.stderr).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

const sandbox = ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc"];
test.skipIf(mac || !!process.env.FAKE_MACOS || spawnSync("bwrap", [...sandbox, "true"]).status !== 0)("GC from a sandbox is refused and leaves the consumer's service running", async () => {
  const f = fixture("sandbox"), marker = join(f.dir, "ready"), finish = join(f.dir, "finish");
  const p = start(f.name, marker, finish, ["-f", f.file, "--disposable-volumes"]);
  await ready(p, marker);
  const gc = spawnSync("bwrap", [...sandbox, process.execPath, cli, "gc", f.name, "--apply"], { env, encoding: "utf8", timeout: 60_000 });
  expect(gc.status).toBe(1);
  expect(gc.stderr).toContain("PID namespace of the Docker daemon");
  await healthy(f.name);
  writeFileSync(finish, "");
  expect(await p.exited).toBe(0);
  expire(f.name);
});

test("manual hold requires a reason and wrong lease cannot release it", () => {
  const f = fixture("hold");
  expect(call("hold", f.name, "-f", f.file).status).not.toBe(0);
  expect(ownedContainers(f.name)).toHaveLength(0);
  const token = hold(f, ["--disposable-volumes"]);
  expect(call("gc", f.name, "--apply").status).toBe(0);
  expect(status(f.name).leases).toHaveLength(1);
  expect(call("release", f.name, "--lease", "wrong").status).not.toBe(0);
  expect(status(f.name).leases).toHaveLength(1);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("changed active configuration is rejected without replacing another consumer", () => {
  const f = fixture("frozen");
  const token = hold(f, ["--disposable-volumes"]);
  const original = ownedContainers(f.name);
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.web.environment = { NEW_VERSION: "changed" };
  writeFileSync(f.file, JSON.stringify(config));
  const p = call("run", f.name, "-f", f.file, "--", "true");
  expect(p.status).not.toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  expect(status(f.name).leases).toHaveLength(1);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
}, 120_000);

test("unmanaged project conflict is preserved", () => {
  const f = fixture("conflict");
  const sentinel = docker("run", "-d", "--label", `com.docker.compose.project=ad-${f.name}`, "python:3.14-alpine", "sleep", "600");
  foreignContainers.push(sentinel);
  const p = call("run", f.name, "-f", f.file, "--", "true");
  expect(p.status).not.toBe(0);
  expect(JSON.parse(docker("inspect", sentinel))[0].State.Running).toBe(true);
  expect(ownedContainers(f.name)).toHaveLength(1);
  docker("rm", "-f", sentinel);
}, 120_000);

test("foreign network member blocks teardown until it disconnects", () => {
  const f = fixture("network");
  const token = hold(f, ["--disposable-volumes"]);
  const sentinel = docker("run", "-d", "--network", `ad-${f.name}_default`, "python:3.14-alpine", "sleep", "600");
  foreignContainers.push(sentinel);
  expect(call("release", f.name, "--lease", token).status).not.toBe(0);
  expect(JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0].State.Running).toBe(true);
  expect(JSON.parse(docker("inspect", sentinel))[0].State.Running).toBe(true);
  docker("stop", sentinel);
  expect(call("gc", f.name, "--apply").status).not.toBe(0);
  expect(JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0].State.Running).toBe(true);
  docker("rm", "-f", sentinel);
  expect(call("gc", f.name, "--apply").status).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("persistent and external volume data survives teardown after source deletion", () => {
  const f = fixture("persistent");
  const external = `ad-e2e-external-${id}`;
  docker("volume", "create", external); retainedVolumes.push(external);
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.volumes.external = { external: true, name: external };
  config.services.web.volumes.push("external:/external");
  writeFileSync(f.file, JSON.stringify(config));
  const token = hold(f);
  docker("exec", ownedContainers(f.name)[0], "sh", "-c", "echo saved >/data/sentinel; echo external >/external/sentinel");
  rmSync(f.file);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  stopped(f.name);
  const reuse = call("run", f.name, "--reuse", "--", "true");
  expect(reuse.status, reuse.stderr).toBe(0);
  expire(f.name);
  retainedVolumes.push(`ad-${f.name}_data`);
  expect(docker("run", "--rm", "-v", `ad-${f.name}_data:/data`, "python:3.14-alpine", "cat", "/data/sentinel")).toBe("saved");
  expect(docker("run", "--rm", "-v", `${external}:/external`, "python:3.14-alpine", "cat", "/external/sentinel")).toBe("external");
}, 120_000);

test("corrupt state blocks GC without stopping its service", () => {
  const f = fixture("corrupt");
  const token = hold(f, ["--disposable-volumes"]);
  const path = stateFile(f.name), original = readFileSync(path, "utf8");
  writeFileSync(path, "{broken");
  expect(call("gc", f.name, "--apply").status).not.toBe(0);
  expect(JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0].State.Running).toBe(true);
  writeFileSync(path, original);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
}, 120_000);

function builtFixture(name: string) {
  const f = fixture(name);
  writeFileSync(join(f.dir, "Dockerfile"), "FROM python:3.14-alpine\nCOPY version /version\n");
  writeFileSync(join(f.dir, "version"), name);
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.web.build = { context: f.dir };
  config.services.web.image = `e2e-should-not-overwrite:${id}`;
  writeFileSync(f.file, JSON.stringify(config));
  return f;
}
function managedImages(name: string) {
  return docker("image", "ls", "-q", "--filter", `label=dev.datalouna.agent-docker.environment=${name}`).split("\n").filter(Boolean);
}

test("built images use isolated tags and expire with their stopped environment", () => {
  const f = builtFixture("images");
  for (const version of ["one", "two"]) {
    writeFileSync(join(f.dir, "version"), version);
    const token = hold(f, ["--disposable-volumes"]);
    expect(managedImages(f.name)).toHaveLength(1);
    expect(call("release", f.name, "--lease", token).status).toBe(0);
    stopped(f.name);
    expect(managedImages(f.name)).toHaveLength(1);
    expire(f.name);
    const remaining = managedImages(f.name);
    expect(remaining, remaining.map(image => docker("image", "inspect", "--format", "{{json .RepoTags}} {{json .RepoDigests}} {{json .Config.Labels}}", image)).join("\n")).toHaveLength(0);
  }
  expect(spawnSync("docker", ["--host", host, "image", "inspect", `e2e-should-not-overwrite:${id}`]).status).not.toBe(0);
}, 120_000);

test("an image used by a stopped foreign container is retained until it is unused", () => {
  const f = builtFixture("referenced");
  const token = hold(f, ["--disposable-volumes"]);
  const image = JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0].Image;
  const sentinel = docker("create", "--label", `com.docker.compose.project=foreign-${id}`, image, "true"); foreignContainers.push(sentinel);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expire(f.name);
  expect(JSON.parse(docker("image", "inspect", image))[0].Id).toBe(image);
  docker("rm", sentinel);
  expect(call("gc", "--apply").status).toBe(0);
  expect(managedImages(f.name)).toHaveLength(0);
}, 120_000);

test("a foreign image tag is preserved by image cleanup", () => {
  const f = builtFixture("retagged");
  const token = hold(f, ["--disposable-volumes"]);
  const image = JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0].Image;
  const tag = `e2e-foreign:${id}`; testImageTags.push(tag);
  docker("tag", image, tag);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expire(f.name);
  expect(JSON.parse(docker("image", "inspect", tag))[0].Id).toBe(image);
  docker("image", "rm", tag);
  expect(call("gc", f.name, "--apply").status).toBe(0);
  expect(managedImages(f.name)).toHaveLength(0);
}, 120_000);

test("hostile remote Docker variables cannot redirect lifecycle or cache cleanup", () => {
  const f = fixture("context");
  const poisoned = { ...env, DOCKER_HOST: "tcp://192.0.2.1:2376", DOCKER_CONTEXT: "does-not-exist", DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: "/missing", BUILDX_BUILDER: "remote-missing" };
  const p = spawnSync(process.execPath, [cli, "run", f.name, "-f", f.file, "--disposable-volumes", "--", "true"], { env: poisoned, encoding: "utf8", timeout: 120_000 });
  expect(p.status, p.stderr).toBe(0);
  const cache = spawnSync(process.execPath, [cli, "cache-gc", "--apply"], { env: poisoned, encoding: "utf8", timeout: 120_000 });
  expect(cache.status, cache.stderr).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("an existing unlabelled volume with the planned name is not adopted", () => {
  const f = fixture("unlabelled");
  const volume = `ad-${f.name}_data`; retainedVolumes.push(volume);
  docker("volume", "create", volume);
  const p = call("hold", f.name, "-f", f.file, "--reason", "must not adopt", "--disposable-volumes");
  expect(p.status).not.toBe(0);
  expect(ownedContainers(f.name)).toHaveLength(0);
  expect(JSON.parse(docker("volume", "inspect", volume))[0].Labels || {}).toEqual({});
}, 120_000);

test("invalid session identity in state fails closed rather than expiring a consumer", () => {
  const f = fixture("invalidstate");
  const token = hold(f, ["--disposable-volumes"]);
  const path = stateFile(f.name), original = readFileSync(path, "utf8");
  const corrupted = JSON.parse(original);
  delete corrupted.leases[0].reason;
  for (const session of [{ id: -1, start: "0", boot: randomUUID() }, { id: process.pid, start: 1, boot: randomUUID() }]) {
    corrupted.leases[0].session = session;
    writeFileSync(path, JSON.stringify(corrupted));
    const result = call("gc", f.name, "--apply");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Invalid state");
    expect(docker("inspect", "-f", "{{.State.Running}}", ownedContainers(f.name)[0])).toBe("true");
  }
  writeFileSync(path, original);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
}, 120_000);

test("disposable anonymous volumes do not accumulate", () => {
  const f = fixture("anonymous");
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.web.volumes.push({ type: "volume", target: "/anonymous" });
  writeFileSync(f.file, JSON.stringify(config));
  const token = hold(f, ["--disposable-volumes"]);
  const container = JSON.parse(docker("inspect", ownedContainers(f.name)[0]))[0];
  const anonymous = container.Mounts.find((v: any) => v.Destination === "/anonymous").Name;
  retainedVolumes.push(anonymous);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expect(JSON.parse(docker("volume", "inspect", anonymous))[0].Name).toBe(anonymous);
  expire(f.name);
  expect(spawnSync("docker", ["--host", host, "volume", "inspect", anonymous]).status).not.toBe(0);
}, 120_000);

test("a foreign container inheriting image labels is never mistaken for an owned service", () => {
  const f = builtFixture("inherited");
  const token = hold(f, ["--disposable-volumes"]);
  const own = ownedContainers(f.name)[0];
  const image = JSON.parse(docker("inspect", own))[0].Image;
  const foreign = docker("create", image, "true"); foreignContainers.push(foreign);
  expect(call("release", f.name, "--lease", token).status).not.toBe(0);
  expect(JSON.parse(docker("inspect", foreign))[0].Id).toBe(foreign);
  expect(JSON.parse(docker("inspect", own))[0].State.Running).toBe(true);
  docker("rm", foreign);
  expect(call("gc", f.name, "--apply").status).toBe(0);
}, 120_000);

test("missing state does not permit adopting a still-running managed stack", () => {
  const f = fixture("loststate");
  const token = hold(f, ["--disposable-volumes"]);
  const originalContainers = ownedContainers(f.name);
  const path = stateFile(f.name), original = readFileSync(path, "utf8");
  rmSync(path);
  const p = call("hold", f.name, "-f", f.file, "--reason", "cannot replace unknown owner", "--disposable-volumes");
  try {
    expect(p.status).not.toBe(0);
    expect(ownedContainers(f.name)).toEqual(originalContainers);
  } finally {
    writeFileSync(path, original);
    call("release", f.name, "--lease", token);
  }
}, 120_000);

test("startup failure cleans partial resources and preserves bounded diagnostic logs", () => {
  const f = fixture("startup");
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  delete config.services.web.healthcheck;
  config.services.web.command = ["sh", "-c", `echo startup-diagnostic-${id} >&2; exit 17`];
  config.services.web.environment = { PRIVATE_TEST_VALUE: `not-persisted-${id}` };
  writeFileSync(f.file, JSON.stringify(config));
  const p = call("hold", f.name, "-f", f.file, "--reason", "failing startup", "--disposable-volumes");
  expect(p.status).not.toBe(0);
  expect(ownedContainers(f.name)).toHaveLength(0);
  const scoped = readdirSync(state, { withFileTypes: true }).find(d => d.isDirectory())!.name;
  const files = readdirSync(join(state, scoped)).filter(f => f.endsWith(".log"));
  const logs = files.map(file => readFileSync(join(state, scoped, file), "utf8")).join("\n");
  expect(logs).toContain(`startup-diagnostic-${id}`);
  expect(logs).not.toContain(`not-persisted-${id}`);
  expect(logs.length).toBeLessThan(2_000_000);
}, 120_000);

test("disabled Docker logging never prevents final cleanup", () => {
  const f = fixture("nologging");
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.web.logging = { driver: "none" };
  writeFileSync(f.file, JSON.stringify(config));
  const token = hold(f, ["--disposable-volumes"]);
  const p = call("release", f.name, "--lease", token);
  expect(p.status, p.stderr).toBe(0);
  stopped(f.name);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("GC preserves a corrupt environment while collecting unrelated orphans", () => {
  const fixtures = [fixture("broken-one"), fixture("broken-two")];
  const tokens = fixtures.map(f => hold(f, ["--disposable-volumes"]));
  const scope = resolve(stateFile(fixtures[0].name), "..");
  // Fault the first fixture in the filesystem's actual enumeration order.
  // The other simulates a crash after final lease removal but before teardown.
  const first = readdirSync(scope).find(file => fixtures.some(f => file === f.name + ".json"))!;
  const index = fixtures.findIndex(f => first === f.name + ".json");
  const broken = fixtures[index], clean = fixtures[1 - index];
  const path = stateFile(broken.name), original = readFileSync(path, "utf8");
  const cleanPath = stateFile(clean.name), orphan = JSON.parse(readFileSync(cleanPath, "utf8"));
  orphan.leases = []; orphan.phase = "cleanup";
  writeFileSync(cleanPath, JSON.stringify(orphan));
  writeFileSync(path, "{invalid");
  try {
    expect(call("gc").stdout).toMatch(new RegExp(`- +${broken.name} +not checked: error`));
    const result = call("gc", "--apply");
    expect(result.status).not.toBe(0);
    expect(JSON.parse(docker("inspect", ownedContainers(broken.name)[0]))[0].State.Running).toBe(true);
    expect(ownedContainers(clean.name)).toHaveLength(0);
  } finally {
    writeFileSync(path, original);
    call("release", broken.name, "--lease", tokens[index]);
    call("gc", clean.name, "--apply");
  }
}, 120_000);

test("idle stack stops immediately, reuses the same container and expires after 72 idle hours", async () => {
  const f = fixture("retention");
  const first = hold(f, ["--disposable-volumes"]);
  const original = ownedContainers(f.name);
  docker("exec", original[0], "sh", "-c", "echo retained >/data/sentinel");
  expect(call("release", f.name, "--lease", first).status).toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  stopped(f.name);
  const idle = status(f.name).idleSince;
  const firstGc = call("gc", f.name, "--apply");
  expect(firstGc.status, firstGc.stderr).toBe(0);
  expect(status(f.name).idleSince).toBe(idle);
  const a = start(f.name, join(f.dir, "ready"), join(f.dir, "done"), ["--reuse"]);
  await ready(a, join(f.dir, "ready"));
  expect(ownedContainers(f.name)).toEqual(original);
  expect(docker("exec", original[0], "cat", "/data/sentinel")).toBe("retained");
  await healthy(f.name);
  expect(status(f.name).idleSince).toBeUndefined();
  writeFileSync(join(f.dir, "done"), "");
  expect(await a.exited).toBe(0);
  expect(Date.parse(status(f.name).idleSince)).toBeGreaterThan(Date.parse(idle));
  const path = stateFile(f.name), m = JSON.parse(readFileSync(path, "utf8"));
  m.idleSince = new Date(Date.now() - 71 * 3600_000).toISOString();
  writeFileSync(path, JSON.stringify(m));
  expect(call("gc", f.name, "--apply").status).toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
  expect(docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=ad-${f.name}`)).toBe("");
}, 120_000);

function savedManifest(name: string, idleMs: number, change: object = {}) {
  const { base, daemon, dir, installation } = registryOf();
  writeFileSync(join(base, dir, `${name}.json`), JSON.stringify({ version: 2, name, project: `ad-${name}`, installation, daemon, created: new Date().toISOString(), phase: "idle", hash: "0".repeat(64), mutable: false, disposable: true, leases: [], idleSince: new Date(Date.now() - idleMs).toISOString(), ...change }));
}
function registryOf() {
  const dir = readdirSync(state, { withFileTypes: true }).find(d => d.isDirectory())!.name;
  return { base: state, dir, installation: readFileSync(join(state, "installation"), "utf8").trim(), daemon: docker("info", "--format", "{{.ID}}") };
}

// Brings the registry to one environment over the limit, counting what other tests of this run left saved.
// The added ones have no Docker resources.
function fillOverLimit(prefix: string): string[] {
  const dir = join(state, registryOf().dir);
  const saved = readdirSync(dir).filter(f => f.endsWith(".json")).map(f => JSON.parse(readFileSync(join(dir, f), "utf8"))).filter(m => m.phase === "idle" && m.disposable);
  const added = Array.from({ length: 31 - saved.length }, (_, i) => `${prefix}-${i}-${id}`);
  added.forEach((name, i) => savedManifest(name, (i + 1) * 60_000));
  return added;
}
function withoutNetwork(f: ReturnType<typeof fixture>) {
  const config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.web.network_mode = "none"; delete config.services.web.ports;
  writeFileSync(f.file, JSON.stringify(config));
  return f;
}
async function lockEnvironments(names: string[]) {
  const script = 'use Fcntl ":flock"; $| = 1; for (@ARGV) { open(my $f, ">>", $_) or die; flock($f, LOCK_EX) or die; push @held, $f } print "locked\n"; <STDIN>';
  const p = Bun.spawn(["perl", "-e", script, ...names.map(name => join(state, registryOf().dir, `${name}.lock`))], { stdin: "pipe", stdout: "pipe" });
  children.push(p);
  const { value } = await p.stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe("locked");
  return p;
}

test("GC removes the longest idle environment over the limit and keeps held and persistent ones", async () => {
  const oldest = fixture("limit-oldest"), persistent = withoutNetwork(fixture("limit-persistent")), held = withoutNetwork(fixture("limit-held"));
  expect(call("release", oldest.name, "--lease", hold(oldest, ["--disposable-volumes"])).status).toBe(0);
  expect(call("release", persistent.name, "--lease", hold(persistent)).status).toBe(0);
  retainedVolumes.push(`ad-${persistent.name}_data`);
  const heldLease = hold(held, ["--disposable-volumes"]);
  for (const [name, hours] of [[oldest.name, 50], [persistent.name, 60]] as const) {
    const path = stateFile(name), m = JSON.parse(readFileSync(path, "utf8"));
    m.idleSince = new Date(Date.now() - hours * 3600_000).toISOString();
    writeFileSync(path, JSON.stringify(m));
  }
  // Locked, they still count, and GC passes them as busy at once.
  const fillers = fillOverLimit("limit-filler");
  const locks = await lockEnvironments(fillers);
  try {
    const dry = call("gc");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(new RegExp(`next gc +${oldest.name} +remove: over the limit of 30`));
    expect(dry.stdout.match(/over the limit/g)).toHaveLength(1);
    expect(ownedContainers(oldest.name)).toHaveLength(1);
    const json = call("gc", "--json");
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(`[${json.stdout.replaceAll("}\n{", "},{")}]`).filter((f: any) => f.action === "evict").map((f: any) => f.environment)).toEqual([oldest.name]);
    const applied = call("gc", "--apply");
    expect(applied.status, applied.stderr).toBe(0);
    expect(ownedContainers(oldest.name)).toHaveLength(0);
    expect(docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=ad-${oldest.name}`)).toBe("");
    stopped(persistent.name);
    expect(status(held.name).leases).toHaveLength(1);
    for (const name of fillers) expect(existsSync(join(state, registryOf().dir, `${name}.json`))).toBe(true);
  } finally { locks.kill(); await locks.exited; for (const name of fillers) rmSync(join(state, registryOf().dir, `${name}.json`), { force: true }); }
  expect(call("release", held.name, "--lease", heldLease).status).toBe(0);
  expire(held.name);
  expire(persistent.name);
}, 180_000);

test("the limit is rechecked right before removal and never applied to a single named environment", () => {
  const f = withoutNetwork(fixture("limit-raced"));
  expect(call("release", f.name, "--lease", hold(f, ["--disposable-volumes"])).status).toBe(0);
  const path = stateFile(f.name), m = JSON.parse(readFileSync(path, "utf8"));
  m.idleSince = new Date(Date.now() - 50 * 3600_000).toISOString();
  writeFileSync(path, JSON.stringify(m));
  // One step of a full sweep, as the sweep reaches this environment.
  const sweep = (daemon = m.daemon) => {
    const options = { name: f.name, files: [], consumer: "e2e", reuse: false, disposable: false, command: [], apply: true, json: false };
    const p = spawnSync(process.execPath, [cli, "_tx", JSON.stringify({ action: "gc", options, limit: true, daemon })], { env: { ...env, AGENT_DOCKER_LOCKED: "1" }, encoding: "utf8", timeout: 120_000 });
    if (daemon !== m.daemon) return p;
    expect(p.status, p.stderr).toBe(0);
    return JSON.parse(p.stdout);
  };
  const fillers = fillOverLimit("limit-newer");
  try {
    expect(JSON.parse(call("gc", f.name, "--apply").stdout).retained).toBe(true);
    // Another agent resumed one environment after the sweep began: 30 saved ones are left.
    rmSync(join(state, registryOf().dir, `${fillers[0]}.json`));
    expect(sweep().retained).toBe(true);
    stopped(f.name);
    savedManifest(fillers[0], 60_000);
    // The lock was taken for another daemon, for example the socket was switched meanwhile.
    const foreign = sweep("another-daemon");
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toContain("Another Docker daemon answers now");
    expect(ownedContainers(f.name)).toHaveLength(1);
    expect(sweep().removed).toBe(true);
    expect(ownedContainers(f.name)).toHaveLength(0);
  } finally { for (const name of fillers) rmSync(join(state, registryOf().dir, `${name}.json`), { force: true }); }
}, 120_000);

test("a blocked removal leaves the saved environment reusable", () => {
  const f = fixture("blocked-removal");
  expect(call("release", f.name, "--lease", hold(f, ["--disposable-volumes"])).status).toBe(0);
  const foreign = docker("create", "--network", `ad-${f.name}_default`, "python:3.14-alpine", "true");
  foreignContainers.push(foreign);
  const path = stateFile(f.name), m = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...m, idleSince: new Date(Date.now() - 73 * 3600_000).toISOString() }));
  expect(call("gc", f.name, "--apply").status).not.toBe(0);
  stopped(f.name);
  docker("rm", foreign);
  expire(f.name);
  expect(ownedContainers(f.name)).toHaveLength(0);
}, 120_000);

test("exhausted Docker address pools are explained with a safe next step", () => {
  const f = fixture("exhausted"), bin = join(f.dir, "bin");
  mkdirSync(bin);
  // Really exhausting the pools would break every other user of this host.
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = up ] && { echo "failed to create network ad-${f.name}_default: Error response from daemon: all predefined address pools have been fully subnetted" >&2; exit 1; }; done\nexec ${Bun.which("docker")} "$@"\n`, { mode: 0o755 });
  const p = spawnSync(process.execPath, [cli, "hold", f.name, "-f", f.file, "--reason", "exhausted pools"], { env: { ...env, PATH: `${bin}:${env.PATH}` }, encoding: "utf8", timeout: 120_000 });
  expect(p.status).not.toBe(0);
  expect(p.stderr).toContain("Docker has no free addresses for a new network");
  expect(p.stderr).toContain("agent-docker gc");
  expect(p.stderr).toContain("default-address-pools");
  expect(p.stderr).toContain("all predefined address pools have been fully subnetted");
  expect(p.stderr).toMatch(/Do not run docker (network|system) prune/);
  expect(status(f.name)).toBeNull();
}, 120_000);

function databaseFixture(name: string) {
  const f = builtFixture(name), config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.db = { image: "postgres:18.4-alpine3.23", environment: { POSTGRES_PASSWORD: "e2e-only", POSTGRES_DB: "e2e" }, volumes: ["pgdata:/var/lib/postgresql"], healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres", "-d", "e2e"], interval: "1s", timeout: "2s", retries: 30 } };
  config.services.web.depends_on = { db: { condition: "service_healthy" } };
  config.volumes.pgdata = {};
  writeFileSync(f.file, JSON.stringify(config));
  return f;
}
function serviceContainer(name: string, service: string) {
  return ownedContainers(name).map(id => JSON.parse(docker("inspect", id))[0]).find(c => c.Config.Labels["com.docker.compose.service"] === service);
}
function sql(id: string, query: string) { return docker("exec", id, "psql", "-U", "postgres", "-d", "e2e", "-At", "-c", query); }

test("successful app replacement removes the old build while preserving the Postgres container and rows", async () => {
  const f = databaseFixture("replace");
  const first = hold(f, ["--disposable-volumes"]);
  const db = serviceContainer(f.name, "db"), old = serviceContainer(f.name, "web");
  sql(db.Id, "create table retained(value int); insert into retained values(42)");
  expect(call("release", f.name, "--lease", first).status).toBe(0);
  writeFileSync(join(f.dir, "version"), "second version");
  // Omitting the flag inherits the original environment policy, preserving DB labels/identity.
  const p = call("hold", f.name, "-f", f.file, "--reason", "replacement");
  expect(p.status, p.stderr).toBe(0);
  expect(serviceContainer(f.name, "db").Id).toBe(db.Id);
  expect(serviceContainer(f.name, "web").Id).not.toBe(old.Id);
  expect(sql(db.Id, "select value from retained")).toBe("42");
  expect(managedImages(f.name)).toHaveLength(1);
  expect(spawnSync("docker", ["--host", host, "image", "inspect", old.Image]).status).not.toBe(0);
  await healthy(f.name);
  expect(call("release", f.name, "--lease", JSON.parse(p.stdout).lease).status).toBe(0);
  stopped(f.name); expire(f.name);
}, 120_000);

test("a failed build keeps the unchanged working stack reusable without rebuilding", () => {
  const f = databaseFixture("buildfail");
  const first = hold(f, ["--disposable-volumes"]);
  const db = serviceContainer(f.name, "db"), old = serviceContainer(f.name, "web");
  sql(db.Id, "create table retained(value int); insert into retained values(43)");
  expect(call("release", f.name, "--lease", first).status).toBe(0);
  writeFileSync(join(f.dir, "Dockerfile"), "FROM python:3.14-alpine\nRUN false\n");
  expect(call("hold", f.name, "-f", f.file, "--reason", "broken build").status).not.toBe(0);
  expect(serviceContainer(f.name, "web").Id).toBe(old.Id);
  expect(JSON.parse(docker("image", "inspect", old.Image))[0].Id).toBe(old.Image);
  const p = call("hold", f.name, "--reuse", "--reason", "previous working version");
  expect(p.status, p.stderr).toBe(0);
  expect(serviceContainer(f.name, "db").Id).toBe(db.Id);
  expect(sql(db.Id, "select value from retained")).toBe("43");
  expect(call("release", f.name, "--lease", JSON.parse(p.stdout).lease).status).toBe(0);
  expire(f.name);
}, 120_000);

test("failed replacement startup retains the previous accepted image and DB data until repaired", () => {
  const f = databaseFixture("startfail");
  const original = readFileSync(f.file, "utf8");
  const first = hold(f, ["--disposable-volumes"]);
  const db = serviceContainer(f.name, "db"), old = serviceContainer(f.name, "web");
  sql(db.Id, "create table retained(value int); insert into retained values(44)");
  expect(call("release", f.name, "--lease", first).status).toBe(0);
  const broken = JSON.parse(original); broken.services.web.command = ["sh", "-c", "exit 17"];
  writeFileSync(f.file, JSON.stringify(broken)); writeFileSync(join(f.dir, "version"), "bad runtime");
  expect(call("hold", f.name, "-f", f.file, "--reason", "broken runtime").status).not.toBe(0);
  expect(status(f.name).needsRepair).toBe(true);
  expect(status(f.name).runtime.acceptedImages).toContain(old.Image);
  expect(JSON.parse(docker("image", "inspect", old.Image))[0].Id).toBe(old.Image);
  expect(call("gc", f.name, "--apply").status).toBe(0);
  expect(JSON.parse(docker("image", "inspect", old.Image))[0].Id).toBe(old.Image);
  expect(call("run", f.name, "--reuse", "--", "true").status).not.toBe(0);
  writeFileSync(f.file, original); writeFileSync(join(f.dir, "version"), "repaired runtime");
  const token = hold(f, ["--disposable-volumes"]);
  expect(serviceContainer(f.name, "db").Id).toBe(db.Id);
  expect(sql(db.Id, "select value from retained")).toBe("44");
  expect(managedImages(f.name)).toHaveLength(1);
  expect(spawnSync("docker", ["--host", host, "image", "inspect", old.Image]).status).not.toBe(0);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expire(f.name);
}, 120_000);

test("reuse replays completed dependencies before starting the saved application", () => {
  const f = fixture("jobs"), config = JSON.parse(readFileSync(f.file, "utf8"));
  config.services.job = { image: "python:3.14-alpine", command: ["sh", "-c", "echo run >>/data/runs"], volumes: ["data:/data"] };
  config.services.web.depends_on = { job: { condition: "service_completed_successfully" } };
  writeFileSync(f.file, JSON.stringify(config));
  const token = hold(f, ["--disposable-volumes"]);
  const original = ownedContainers(f.name);
  expect(docker("exec", serviceContainer(f.name, "web").Id, "cat", "/data/runs").trim()).toBe("run");
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  const p = call("hold", f.name, "--reuse", "--reason", "reuse with migration");
  expect(p.status, p.stderr).toBe(0);
  expect(ownedContainers(f.name)).toEqual(original);
  expect(docker("exec", serviceContainer(f.name, "web").Id, "cat", "/data/runs").trim()).toBe("run\nrun");
  expect(call("release", f.name, "--lease", JSON.parse(p.stdout).lease).status).toBe(0);
  expire(f.name);
}, 120_000);

test("expiration racing a new acquisition never stops the newly registered consumer", async () => {
  const f = fixture("expiry-race"), token = hold(f, ["--disposable-volumes"]);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  const path = stateFile(f.name), m = JSON.parse(readFileSync(path, "utf8"));
  m.idleSince = new Date(Date.now() - 73 * 3600_000).toISOString();
  writeFileSync(path, JSON.stringify(m));
  const gc = Bun.spawn([process.execPath, cli, "gc", f.name, "--apply"], { env, stdout: "pipe", stderr: "pipe" });
  const consumer = start(f.name, join(f.dir, "ready"), join(f.dir, "done"), ["-f", f.file, "--disposable-volumes"]);
  await ready(consumer, join(f.dir, "ready"));
  expect(await gc.exited).toBe(0);
  expect(status(f.name).leases).toHaveLength(1);
  await healthy(f.name);
  writeFileSync(join(f.dir, "done"), ""); expect(await consumer.exited).toBe(0);
  stopped(f.name); expire(f.name);
}, 120_000);

test("active built stack is frozen and reuse registers separately without rebuilding", () => {
  const f = builtFixture("active-build"), token = hold(f, ["--disposable-volumes"]);
  const original = serviceContainer(f.name, "web");
  expect(call("hold", f.name, "-f", f.file, "--reason", "must not rebuild").status).not.toBe(0);
  const reuse = call("run", f.name, "--reuse", "--", "true");
  expect(reuse.status, reuse.stderr).toBe(0);
  expect(serviceContainer(f.name, "web").Id).toBe(original.Id);
  expect(serviceContainer(f.name, "web").State.Running).toBe(true);
  expect(status(f.name).leases).toHaveLength(1);
  expect(managedImages(f.name)).toHaveLength(1);
  expect(call("release", f.name, "--lease", token).status).toBe(0);
  expire(f.name);
}, 120_000);

test("an unrelated container disappearing during inspection does not block safe stopping", () => {
  const f = fixture("disappearing"), token = hold(f, ["--disposable-volumes"]);
  const ghost = docker("create", "python:3.14-alpine", "true"); foreignContainers.push(ghost);
  const bin = join(f.dir, "bin"); mkdirSync(bin);
  const marker = join(f.dir, "removed");
  // Model an independent task removing its own container just after the list snapshot.
  const wrapper = `#!${process.execPath}\nimport{spawnSync}from'node:child_process';import{existsSync,writeFileSync}from'node:fs';const args=process.argv.slice(2);const p=spawnSync(${JSON.stringify(Bun.which("docker"))},args,{encoding:'utf8',maxBuffer:Infinity});if(args.includes('ps')&&args.includes('-aq')&&!args.includes('--filter')&&!existsSync(${JSON.stringify(marker)})){spawnSync(${JSON.stringify(Bun.which("docker"))},['--host',${JSON.stringify(host)},'rm',${JSON.stringify(ghost)}]);writeFileSync(${JSON.stringify(marker)},'removed')}process.stdout.write(p.stdout||'');process.stderr.write(p.stderr||'');process.exitCode=p.status??1;`;
  writeFileSync(join(bin, "docker"), wrapper, { mode: 0o755 });
  const result = spawnSync(process.execPath, [cli, "release", f.name, "--lease", token], { env: { ...env, PATH: bin + ":" + env.PATH }, encoding: "utf8", timeout: 120_000 });
  expect(existsSync(marker)).toBe(true);
  expect(result.status, result.stderr).toBe(0);
  stopped(f.name); expire(f.name);
}, 120_000);
