#!/usr/bin/env bun
// Smoke-тест установленной команды на реальном реестре: HTTP 200 через `port`, остановка после
// последнего release, `--reuse` того же контейнера, принудительное завершение по повторному сигналу,
// удаление после имитации 73 часов простоя. Оставляет только `.lock`/`.log` окружения в реестре.
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, openSync, writeSync, closeSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const ad = join(homedir(), ".local/bin/agent-docker");
const name = `installed-smoke-${randomUUID().slice(0, 8)}`;
const dir = mkdtempSync(join(tmpdir(), "agent-docker-smoke-"));
const compose = join(dir, "compose.json");
writeFileSync(compose, JSON.stringify({
  services: { web: {
    image: "python:3.14-alpine", init: true, command: ["python", "-m", "http.server", "8080"],
    ports: ["127.0.0.1::8080"], volumes: ["data:/data"], working_dir: "/data",
    healthcheck: { test: ["CMD", "python", "-c", "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080')"], interval: "1s", timeout: "2s", retries: 20 },
  } }, volumes: { data: {} },
}));

function run(...args: string[]) { return spawnSync(ad, args, { encoding: "utf8", timeout: 180_000 }); }
function ok(p: ReturnType<typeof run>, step: string): string { if (p.status !== 0) throw new Error(`${step}: ${p.stderr || p.stdout}`); return p.stdout.trim(); }
// On macOS the utility uses the socket of the current Docker context.
const host = process.platform === "darwin" ? [] : ["--host", "unix:///var/run/docker.sock"];
function docker(...args: string[]): string { return ok(spawnSync("docker", [...host, ...args], { encoding: "utf8" }), args[0]); }
function status() { return JSON.parse(ok(run("status", name, "--json"), "status")); }
function containers(): string[] { return docker("ps", "-aq", "--filter", `label=com.docker.compose.project=ad-${name}`).split("\n").filter(Boolean); }
function check(condition: boolean, message: string): void { if (!condition) throw new Error(`FAIL: ${message}`); console.log(`ok: ${message}`); }

try {
  const probe = "const a=require('node:child_process').execFileSync(process.argv[1],['port',process.env.AGENT_DOCKER_ENV,'web','8080']).toString().trim();fetch('http://'+a+'/').then(r=>{console.log(r.status);process.exit(r.status===200?0:1)})";
  check(ok(run("run", name, "-f", compose, "--disposable-volumes", "--", process.execPath, "-e", probe, ad), "first run").endsWith("200"), "HTTP 200 через agent-docker port");
  const [container] = containers();
  check(status().phase === "idle" && docker("inspect", "-f", "{{.State.Running}}", container) === "false", "последний release остановил контейнер, фаза idle");
  ok(run("run", name, "--reuse", "--", "true"), "reuse");
  check(containers()[0] === container && status().phase === "idle", "--reuse поднял тот же контейнер и снова остановил его");

  const stubborn = Bun.spawn([ad, "run", name, "--reuse", "--", process.execPath, "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdout: "ignore", stderr: "pipe" });
  const deadline = Date.now() + 60_000;
  for (;;) { const s = status(); if (s.phase === "ready" && s.leases.length) break; if (Date.now() > deadline) throw new Error("аренда не появилась"); await Bun.sleep(500); }
  stubborn.kill("SIGTERM"); await Bun.sleep(1500);
  check(stubborn.exitCode === null, "команда пережила первый SIGTERM");
  stubborn.kill("SIGTERM");
  check((await stubborn.exited) === 143, "повторный SIGTERM завершил run с кодом 143");
  check(status().phase === "idle", "после принудительного завершения окружение idle");

  const stateBase = join(homedir(), ".local/state/agent-docker");
  const path = readdirSync(stateBase, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(stateBase, d.name, `${name}.json`)).find(existsSync)!;
  const m = JSON.parse(readFileSync(path, "utf8")); m.idleSince = new Date(Date.now() - 73 * 3600_000).toISOString();
  const temp = `${path}.${randomUUID()}.tmp`, fd = openSync(temp, "w", 0o600); writeSync(fd, JSON.stringify(m, null, 2) + "\n"); closeSync(fd); renameSync(temp, path);
  check(JSON.parse(ok(run("gc", name, "--apply"), "gc")).removed === true, "истёкшее окружение удалено");
  check(containers().length === 0 && !existsSync(path), "контейнеров и манифеста не осталось");
  console.log(`Smoke-тест ${name} пройден`);
} finally { rmSync(dir, { recursive: true, force: true }); }
