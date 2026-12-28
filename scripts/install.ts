#!/usr/bin/env bun
// Устанавливает закоммиченный HEAD этого репозитория как новый релиз agent-docker на этом хосте.
// Протокол: бэкап, остановка только своих таймеров, окно обслуживания (заглушка launcher, ожидание
// старых процессов), отказ при любой аренде в реестре, атомарная смена `current`, запись install.json.
import { existsSync, mkdirSync, cpSync, readFileSync, writeFileSync, readdirSync, symlinkSync, renameSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { withMaintenance } from "../integration/maintenance.ts";

if (process.platform !== "linux") throw new Error("scripts/install.ts поддерживает только Linux; на macOS обновляйтесь через git pull");

const repo = resolve(import.meta.dir, "..");
const home = process.env.HOME!;
const base = join(home, ".local/share/agent-docker"), current = join(base, "current");
const launcher = join(home, ".local/bin/agent-docker"), stateBase = join(home, ".local/state/agent-docker");

function sh(...cmd: string[]): string {
  const p = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" });
  if (p.status !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr || p.stdout}`);
  return p.stdout;
}

if (sh("git", "-C", repo, "status", "--porcelain").trim()) throw new Error("Рабочая копия не чиста; релиз собирается из HEAD");
const revision = sh("git", "-C", repo, "rev-parse", "HEAD").trim();
const release = join(base, "releases", revision);
const previous = realpathSync(current);
if (previous === release) throw new Error(`Ревизия ${revision.slice(0, 7)} уже установлена`);
if (!existsSync(release)) {
  mkdirSync(release, { recursive: true, mode: 0o700 });
  sh("sh", "-c", 'git -C "$1" archive HEAD | tar -x -C "$2"', "_", repo, release);
  writeFileSync(join(release, ".revision"), revision + "\n");
}
const backup = join(home, "migration-backups", `agent-docker-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(backup, { recursive: true, mode: 0o700 });
cpSync(join(base, "install.json"), join(backup, "install.json.before"));
cpSync(launcher, join(backup, "agent-docker.launcher.before"));
writeFileSync(join(backup, "current.before"), previous + "\n");
cpSync(previous, join(backup, "previous-release"), { recursive: true });

sh("systemctl", "--user", "stop", "agent-docker-gc.timer", "agent-docker-cache-gc.timer");
let record: Record<string, unknown> | undefined;
try {
  for (const unit of ["agent-docker-gc.service", "agent-docker-cache-gc.service"]) {
    const deadline = Date.now() + 15 * 60_000;
    while (spawnSync("systemctl", ["--user", "is-active", "--quiet", unit]).status === 0) {
      if (Date.now() > deadline) throw new Error(`${unit} всё ещё выполняется`);
      await Bun.sleep(500);
    }
  }
  const entrypoints = [launcher, join(current, "src/cli.ts"), join(previous, "src/cli.ts"), join(release, "src/cli.ts")];
  await withMaintenance({ launcher, entrypoints, timeoutMs: 120_000 }, async () => {
    for (const dir of readdirSync(stateBase, { withFileTypes: true }).filter(d => d.isDirectory())) {
      for (const file of readdirSync(join(stateBase, dir.name)).filter(f => f.endsWith(".json"))) {
        const m = JSON.parse(readFileSync(join(stateBase, dir.name, file), "utf8"));
        if (m.leases?.length) throw new Error(`Активная аренда в ${file}; установка отложена`);
      }
    }
    const temp = `${current}.${process.pid}.next`;
    symlinkSync(release, temp); renameSync(temp, current);
    const archiveSha256 = sh("sh", "-c", 'tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - -C "$1" . | sha256sum', "_", release).split(" ")[0];
    record = { revision, repository: repo, previousRelease: previous, archiveSha256, release, backup, installed: new Date().toISOString() };
    writeFileSync(join(base, "install.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  });
} finally {
  sh("systemctl", "--user", "start", "agent-docker-gc.timer", "agent-docker-cache-gc.timer");
}
record!.timers = sh("systemctl", "--user", "list-timers", "agent-docker-gc.timer", "agent-docker-cache-gc.timer").trim();
writeFileSync(join(base, "install.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
console.log(`Установлен ${revision.slice(0, 7)}; предыдущий релиз ${previous}; бэкап ${backup}`);
