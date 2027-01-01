import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyTimers, type TimerContext } from "../integration/timers.ts";
import { command } from "./fake-macos.ts";

// A host of its own for every test: an empty home and a PATH with nothing but imitations that write down their calls.
const root = mkdtempSync(join(tmpdir(), "agent-docker-timers-")), integration = resolve(import.meta.dir, "../integration");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const units = ["agent-docker-cache-gc.service", "agent-docker-cache-gc.timer", "agent-docker-gc.service", "agent-docker-gc.timer"];
const jobs = ["dev.datalouna.agent-docker.cache-gc", "dev.datalouna.agent-docker.gc"];
let count = 0;
function host(platform: "linux" | "darwin", scripts: Record<string, string | undefined> = {}) {
  const dir = join(root, String(count++)), home = join(dir, "home"), bin = join(dir, "bin"), journal = join(dir, "journal"), releases = join(dir, "releases");
  // A directory in releases that is no release must not get in the way.
  for (const path of [home, bin, join(releases, ".staging-left")]) mkdirSync(path, { recursive: true });
  const imitations: Record<string, string | undefined> = { systemctl: "", launchctl: '[ "$1" != print ]', docker: "", id: "echo adm docker", sg: "", ...scripts };
  for (const [name, script] of Object.entries(imitations)) if (script !== undefined) command(bin, name, `echo "${name} $*" >> '${journal}'\n${script}`);
  const c: TimerContext = { home, release: release(releases, "new"), releases, platform, env: { PATH: bin, AGENT_DOCKER_SG: join(bin, "sg") }, uid: 501 };
  // Every call since the previous reading.
  function calls(): string[] {
    const lines = existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n") : [];
    rmSync(journal, { force: true });
    return lines;
  }
  return { c, calls, to: join(home, platform === "linux" ? ".config/systemd/user" : "Library/LaunchAgents"), kind: platform === "linux" ? "systemd" : "launchd" };
}
// A release with the real timer files; a mark makes the named ones differ from every other release.
function release(releases: string, name: string, marked: string[] = []): string {
  const dir = join(releases, name);
  cpSync(integration, join(dir, "integration"), { recursive: true });
  for (const file of marked) writeFileSync(join(dir, "integration", file), readFileSync(join(dir, "integration", file), "utf8") + `# ${name}\n`);
  return dir;
}
function skipped(c: TimerContext, reason: string): string[] {
  return [`cleanup timers were not set up (${reason}); run "agent-docker gc --apply" by hand, and "bun ${c.home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later`];
}
const probes = ["systemctl --user show-environment", "id -nG"];

test("Linux: the first run copies the units and enables both timers", () => {
  const h = host("linux");
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  for (const unit of units) expect(readFileSync(join(h.to, unit), "utf8")).toBe(readFileSync(join(integration, "systemd", unit), "utf8"));
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload", "systemctl --user enable --now agent-docker-cache-gc.timer", "systemctl --user enable --now agent-docker-gc.timer"]);
});

test("Linux: the next run changes nothing, so a timer the user disabled stays disabled", () => {
  const h = host("linux");
  applyTimers(h.c); h.calls();
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(probes);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

test("Linux: files of an earlier release are replaced without enabling their timers", () => {
  const h = host("linux"), changed = ["agent-docker-gc.service", "agent-docker-gc.timer"];
  const old = release(h.c.releases, "old", changed.map(unit => `systemd/${unit}`));
  applyTimers({ ...h.c, release: old }); h.calls();
  expect(readFileSync(join(h.to, changed[0]), "utf8")).toEndWith("# old\n");
  expect(applyTimers(h.c)).toEqual([]);
  for (const unit of units) expect(readFileSync(join(h.to, unit), "utf8")).toBe(readFileSync(join(integration, "systemd", unit), "utf8"));
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload"]);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

test("Linux: an edited file stays, with a warning, and only the timer created now is enabled", () => {
  const h = host("linux"), edited = join(h.to, "agent-docker-gc.timer");
  mkdirSync(h.to, { recursive: true });
  writeFileSync(edited, "[Timer]\nOnCalendar=weekly\n");
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(readFileSync(edited, "utf8")).toBe("[Timer]\nOnCalendar=weekly\n");
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload", "systemctl --user enable --now agent-docker-cache-gc.timer"]);
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(h.calls()).toEqual(probes);
});

test("Linux: a unit that links into a release is replaced, the release is not written", () => {
  const h = host("linux"), old = release(h.c.releases, "old", ["systemd/agent-docker-gc.service"]);
  const target = join(old, "integration/systemd/agent-docker-gc.service"), before = readFileSync(target, "utf8");
  mkdirSync(h.to, { recursive: true });
  symlinkSync(target, join(h.to, "agent-docker-gc.service"));
  expect(applyTimers(h.c)).toEqual([]);
  expect(readFileSync(target, "utf8")).toBe(before);
  expect(lstatSync(join(h.to, "agent-docker-gc.service")).isFile()).toBe(true);
  expect(readFileSync(join(h.to, "agent-docker-gc.service"), "utf8")).toBe(readFileSync(join(integration, "systemd/agent-docker-gc.service"), "utf8"));
});

test.each([["linux", units[3]], ["darwin", `${jobs[1]}.plist`]] as const)("%s: a link left under the temporary name of %s is removed, never written through", (platform, name) => {
  const h = host(platform), kept = join(h.c.home, "kept");
  mkdirSync(h.to, { recursive: true });
  writeFileSync(kept, "kept");
  symlinkSync(kept, join(h.to, `${name}.tmp`));
  expect(applyTimers(h.c)).toEqual([]);
  expect(readFileSync(kept, "utf8")).toBe("kept");
  expect(lstatSync(join(h.to, name)).isFile()).toBe(true);
  expect(readFileSync(join(h.to, name), "utf8")).toBe(readFileSync(join(integration, h.kind, name), "utf8"));
  expect(readdirSync(h.to).sort()).toEqual(platform === "linux" ? units : jobs.map(job => `${job}.plist`));
});

test.each([
  ["systemctl is not in PATH", { systemctl: undefined }, []],
  ["systemctl --user does not answer", { systemctl: "exit 1" }, ["systemctl --user show-environment"]],
  ["docker is not in PATH", { docker: undefined }, ["systemctl --user show-environment"]],
  ["sg is missing", { sg: undefined }, ["systemctl --user show-environment"]],
  ["the user is not in the docker group", { id: "echo adm dockerx xdocker" }, probes],
  ["the user is not in the docker group", { id: "echo docker; exit 1" }, probes],
  ["the user is not in the docker group", { id: undefined }, ["systemctl --user show-environment"]],
])("Linux: timers are skipped when %s", (reason, scripts, calls) => {
  const h = host("linux", scripts);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, reason === "sg is missing" ? `${h.c.env.AGENT_DOCKER_SG} is missing` : reason));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(calls);
});

test("Linux: sg is looked for at /usr/bin/sg", () => {
  const h = host("linux"), c = { ...h.c, env: { PATH: h.c.env.PATH } };
  expect(applyTimers(c)).toEqual(existsSync("/usr/bin/sg") ? [] : skipped(c, "/usr/bin/sg is missing"));
});

test("Linux: a failing systemctl is a warning with the command and what it said", () => {
  const h = host("linux", { systemctl: 'case "$2" in enable) echo "Failed to enable unit:" >&2; echo " access denied" >&2; exit 1;; daemon-reload) echo busy; exit 3;; esac' });
  expect(applyTimers(h.c)).toEqual([
    '"systemctl --user daemon-reload" failed: busy',
    '"systemctl --user enable --now agent-docker-cache-gc.timer" failed: Failed to enable unit: access denied',
    '"systemctl --user enable --now agent-docker-gc.timer" failed: Failed to enable unit: access denied',
  ]);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

test("macOS: the first run copies the jobs and loads them", () => {
  const h = host("darwin");
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(jobs.map(job => `${job}.plist`));
  for (const job of jobs) expect(readFileSync(join(h.to, `${job}.plist`), "utf8")).toBe(readFileSync(join(integration, "launchd", `${job}.plist`), "utf8"));
  expect(existsSync(join(h.c.home, "Library/Logs"))).toBe(true);
  expect(h.calls()).toEqual(jobs.map(job => `launchctl bootstrap gui/501 ${join(h.to, job)}.plist`));
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual([]);
});

test.each([
  ["loaded", "", (job: string, file: string) => [`launchctl print gui/501/${job}`, `launchctl bootout gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`]],
  ["not loaded", '[ "$1" != print ] || exit 113', (job: string) => [`launchctl print gui/501/${job}`]],
])("macOS: an updated job that is %s is reloaded only if it was loaded", (_, launchctl, expected) => {
  const h = host("darwin", { launchctl }), job = jobs[1], file = join(h.to, `${job}.plist`);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`launchd/${job}.plist`]) }); h.calls();
  expect(applyTimers(h.c)).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe(readFileSync(join(integration, "launchd", `${job}.plist`), "utf8"));
  expect(h.calls()).toEqual(expected(job, file));
});

test("macOS: an edited job stays, with a warning, and is not loaded", () => {
  const h = host("darwin"), edited = join(h.to, `${jobs[1]}.plist`);
  mkdirSync(h.to, { recursive: true });
  writeFileSync(edited, "<plist/>");
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(readFileSync(edited, "utf8")).toBe("<plist/>");
  expect(h.calls()).toEqual([`launchctl bootstrap gui/501 ${join(h.to, jobs[0])}.plist`]);
});

test.each([
  ["launchctl is not in PATH", { launchctl: undefined }],
  ["docker is not in PATH", { docker: undefined }],
])("macOS: timers are skipped when %s", (reason, scripts) => {
  const h = host("darwin", scripts);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, reason));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual([]);
});

test("macOS: a failing launchctl is a warning with the command and what it said", () => {
  const h = host("darwin", { launchctl: 'echo "Bootstrap failed: 5: Input/output error" >&2; exit 5' }), files = jobs.map(job => `${join(h.to, job)}.plist`);
  expect(applyTimers(h.c)).toEqual(files.map(file => `"launchctl bootstrap gui/501 ${file}" failed: Bootstrap failed: 5: Input/output error`));
  expect(readdirSync(h.to).sort()).toEqual(jobs.map(job => `${job}.plist`));
});
