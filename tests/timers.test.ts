import { afterAll, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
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
  const imitations: Record<string, string | undefined> = { systemctl: "", launchctl: '[ "$1" != print ]', docker: "", id: "echo adm docker", ...scripts };
  for (const [name, script] of Object.entries(imitations)) if (script !== undefined) command(bin, name, `echo "${name} $*" >> '${journal}'\n${script}`);
  if (!("dscacheutil" in scripts)) account(bin, home);
  const c: TimerContext = { home, release: release(releases, "new"), releases, pending: join(dir, "timers.pending"), platform, env: { PATH: bin, AGENT_DOCKER_SOCKET: join(dir, "docker.sock") }, uid: 501 };
  // Every call since the previous reading.
  function calls(): string[] {
    const lines = existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n") : [];
    rmSync(journal, { force: true });
    return lines;
  }
  return { c, calls, bin, to: join(home, platform === "linux" ? ".config/systemd/user" : "Library/LaunchAgents"), kind: platform === "linux" ? "systemd" : "launchd" };
}
// What macOS knows of the user, whatever HOME is. It only answers, so it stays out of the journal.
function account(bin: string, home: string): void { command(bin, "dscacheutil", `[ "$*" = "-q user -a uid 501" ] && printf '%s\\n' 'name: user' 'uid: 501' 'dir: ${home}' 'shell: /bin/zsh'`); }
// The imitations have no PATH of their own, so their scripts use what sh has built in and "${0%/*}", the directory they lie in.
function listed(c: TimerContext): unknown { return existsSync(c.pending) ? JSON.parse(readFileSync(c.pending, "utf8")) : "no file"; }
// Writes down what timers.pending holds at every call that changes something.
const watching = 'case "$1$2" in print*|--usershow-environment) ;; *) names=; read -r names < "${0%/*}/../timers.pending"; echo "$names" >> "${0%/*}/seen";; esac';
// launchctl that remembers which jobs are loaded and loads none while "broken" lies next to it.
const remembering = `loaded="\${0%/*}/loaded-"
case "$1" in
  print) [ -e "$loaded\${2##*/}" ];;
  bootout) [ -e "$loaded\${2##*/}" ] || exit 3; /bin/rm "$loaded\${2##*/}";;
  bootstrap) job=\${3##*/}; job=\${job%.plist}
    if [ -e "$loaded$job" ] || [ -e "\${0%/*}/broken" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    : > "$loaded$job";;
esac`;
// A release with the real timer files, in a directory named as a release is; a mark makes the named files differ from
// every other release.
function release(releases: string, name: string, marked: string[] = []): string {
  const dir = join(releases, Buffer.from(name).toString("hex").padEnd(40, "0"));
  cpSync(integration, join(dir, "integration"), { recursive: true });
  for (const file of marked) writeFileSync(join(dir, "integration", file), readFileSync(join(dir, "integration", file), "utf8") + `# ${name}\n`);
  return dir;
}
function skipped(c: TimerContext, reason: string): string[] {
  return [`cleanup timers were not set up (${reason}); run "agent-docker gc --apply" by hand, and "bun ${c.home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later`];
}
const probes = ["systemctl --user show-environment", "id -nG"];
// What a run that gets as far as the units calls whatever it finds.
const always = [...probes, "systemctl --user daemon-reload"];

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
  expect(h.calls()).toEqual(always);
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

test.each([
  ["linux", "timer", [".DS_Store", `${units[3]}.bak`, "notimer", "noservice", "extra.plist"]],
  ["darwin", "plist", [".DS_Store", `${jobs[1]}.plist.bak`, "noplist", "extra.timer", "extra.service"]],
] as const)("%s: whatever lies next to the units of the release and is no regular file of their kind is passed by", (platform, kind, names) => {
  const h = host(platform), from = join(h.c.release, "integration", h.kind), own = join(h.c.home, "../own");
  writeFileSync(own, "mine");
  for (const name of names) writeFileSync(join(from, name), "left");
  mkdirSync(join(from, `directory.${kind}`));
  symlinkSync(own, join(from, `linked.${kind}`));
  symlinkSync(join(h.c.home, "gone"), join(from, `dangling.${kind}`));
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(platform === "linux" ? units : jobs.map(job => `${job}.plist`));
  expect(h.calls()).toEqual(platform === "linux" ? [...always, `systemctl --user enable --now ${units[1]}`, `systemctl --user enable --now ${units[3]}`] : jobs.map(job => `launchctl bootstrap gui/501 ${join(h.to, job)}.plist`));
  expect(listed(h.c)).toBe("no file");
});

test.each(["linux", "darwin"] as const)("%s: units the release reaches through a linked directory are passed by", platform => {
  const h = host(platform), from = join(h.c.release, "integration", h.kind), elsewhere = join(h.c.home, "../elsewhere");
  renameSync(from, elsewhere);
  symlinkSync(elsewhere, from);
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to)).toEqual([]);
  expect(h.calls()).toEqual(platform === "linux" ? always : []);
  expect(listed(h.c)).toBe("no file");
});

test("Linux: the units of a release that is itself reached through a link, as in a linked home, are set up", () => {
  const h = host("linux"), linked = join(h.c.releases, "../linked");
  symlinkSync(h.c.releases, linked);
  expect(applyTimers({ ...h.c, releases: linked, release: join(linked, basename(h.c.release)) })).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

const revision = "0123456789abcdef0123456789abcdef01234567";
test.each([
  ["under a name of the user's", (releases: string, copy: (dir: string) => void) => copy(join(releases, "backup"))],
  ["under a revision with a letter after it", (releases: string, copy: (dir: string) => void) => copy(join(releases, revision + "a"))],
  ["under a revision with a letter before it", (releases: string, copy: (dir: string) => void) => copy(join(releases, "a" + revision))],
  ["under a revision, as a link to the user's own file", (releases: string, _: unknown, own: string) => {
    mkdirSync(join(releases, revision, "integration/systemd"), { recursive: true });
    symlinkSync(own, join(releases, revision, "integration/systemd", units[3]));
  }],
  ["under a revision that is a link to a directory", (releases: string, copy: (dir: string) => void) => { copy(join(releases, "../elsewhere")); symlinkSync(join(releases, "../elsewhere"), join(releases, revision)); }],
  ["under a revision, in a directory that is a link", (releases: string, copy: (dir: string) => void) => {
    copy(join(releases, "../elsewhere"));
    mkdirSync(join(releases, revision));
    symlinkSync(join(releases, "../elsewhere/integration"), join(releases, revision, "integration"));
  }],
])("Linux: a unit equal to a file that lies in releases %s is the user's and stays", (_, create) => {
  const h = host("linux"), own = join(h.to, units[3]), text = "[Timer]\nOnCalendar=weekly\n";
  mkdirSync(h.to, { recursive: true });
  writeFileSync(own, text);
  create(h.c.releases, dir => { mkdirSync(join(dir, "integration/systemd"), { recursive: true }); writeFileSync(join(dir, "integration/systemd", units[3]), text); }, own);
  expect(applyTimers(h.c)).toEqual([`${own} was edited and is left as is`]);
  expect(lstatSync(own).isFile()).toBe(true);
  expect(readFileSync(own, "utf8")).toBe(text);
});

test("Linux: files of an earlier release are replaced when releases is reached through a link", () => {
  const h = host("linux"), linked = join(h.c.releases, "../linked");
  symlinkSync(h.c.releases, linked);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`systemd/${units[3]}`]) });
  expect(applyTimers({ ...h.c, releases: linked })).toEqual([]);
  expect(readFileSync(join(h.to, units[3]), "utf8")).toBe(readFileSync(join(integration, "systemd", units[3]), "utf8"));
});

test("Linux: a service file that was removed is created again and systemd reads it", () => {
  const h = host("linux");
  applyTimers(h.c); h.calls();
  rmSync(join(h.to, units[2]));
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload"]);
});

test("Linux: an edited file stays, with a warning, and only the timer created now is enabled", () => {
  const h = host("linux"), edited = join(h.to, "agent-docker-gc.timer");
  mkdirSync(h.to, { recursive: true });
  writeFileSync(edited, "[Timer]\nOnCalendar=weekly\n");
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(readFileSync(edited, "utf8")).toBe("[Timer]\nOnCalendar=weekly\n");
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload", "systemctl --user enable --now agent-docker-cache-gc.timer"]);
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(h.calls()).toEqual(always);
});

test.each([
  ["to the same file of a release", (c: TimerContext) => join(c.release, "integration/systemd", units[3])],
  ["to nothing", (c: TimerContext) => join(c.home, "gone")],
])("Linux: a timer that is a link %s is the user's: it stays, with a warning, and is not enabled", (_, target) => {
  const h = host("linux"), link = join(h.to, units[3]);
  mkdirSync(h.to, { recursive: true });
  symlinkSync(target(h.c), link);
  expect(applyTimers(h.c)).toEqual([`${link} was edited and is left as is`]);
  expect(readlinkSync(link)).toBe(target(h.c));
  expect(existsSync(join(h.c.home, "gone"))).toBe(false);
  expect(readFileSync(join(h.c.release, "integration/systemd", units[3]), "utf8")).toBe(readFileSync(join(integration, "systemd", units[3]), "utf8"));
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload", `systemctl --user enable --now ${units[1]}`]);
});

test("Linux: a timer named in timers.pending is enabled though its file is in place, and the name goes", () => {
  const h = host("linux");
  applyTimers(h.c); h.calls();
  writeFileSync(h.c.pending, JSON.stringify([units[3], "of-another-release.timer", units[2]]));
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual([...probes, "systemctl --user daemon-reload", `systemctl --user enable --now ${units[3]}`]);
  expect(listed(h.c)).toBe("no file");
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(always);
});

test("Linux: a timer that could not be enabled stays in timers.pending until a run enables it", () => {
  const h = host("linux", { systemctl: `[ "$2 $4" != "enable ${units[3]}" ] || [ ! -e "\${0%/*}/broken" ] || { echo denied >&2; exit 1; }` });
  const enabling = [...probes, "systemctl --user daemon-reload", `systemctl --user enable --now ${units[3]}`];
  writeFileSync(join(h.bin, "broken"), "");
  for (const calls of [[...enabling.slice(0, 3), `systemctl --user enable --now ${units[1]}`, enabling[3]], enabling]) {
    expect(applyTimers(h.c)).toEqual([`"systemctl --user enable --now ${units[3]}" failed: denied`]);
    expect(h.calls()).toEqual(calls);
    expect(listed(h.c)).toEqual([units[3]]);
  }
  rmSync(join(h.bin, "broken"));
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(enabling);
  expect(listed(h.c)).toBe("no file");
});

test("Linux: the names are written down before the first command that changes anything and leave one by one", () => {
  const h = host("linux", { systemctl: watching });
  expect(applyTimers(h.c)).toEqual([]);
  expect(readFileSync(join(h.bin, "seen"), "utf8").trim().split("\n").map(names => JSON.parse(names))).toEqual([[units[1], units[3]], [units[1], units[3]], [units[3]]]);
  expect(listed(h.c)).toBe("no file");
});

// Root reads a file whatever its mode is.
test.each(process.getuid!() === 0 ? [] : [
  ["linux", units[2], [units[0], units[1]], [units[1], units[3]]],
  ["darwin", `${jobs[1]}.plist`, [`${jobs[0]}.plist`], jobs.map(job => `${job}.plist`)],
] as const)("%s: a timer placed by a run that failed on a later file is switched on by the next run", (platform, later, placed, names) => {
  const h = host(platform), unreadable = join(h.c.release, "integration", h.kind, later);
  chmodSync(unreadable, 0); // cannot be copied, so this one cannot be placed
  const warnings = applyTimers(h.c);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toStartWith("cleanup timers were not set up (");
  expect(readdirSync(h.to).sort()).toEqual([...placed]);
  expect(listed(h.c)).toEqual(names);
  expect(h.calls()).toEqual(platform === "linux" ? probes : []);
  chmodSync(unreadable, 0o644);
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(platform === "linux"
    ? [...always, ...names.map(name => `systemctl --user enable --now ${name}`)]
    : [`launchctl print gui/501/${jobs[0]}`, ...names.map(name => `launchctl bootstrap gui/501 ${join(h.to, name)}`)]);
  expect(listed(h.c)).toBe("no file");
});

test.each(["linux", "darwin"] as const)("%s: nothing is placed when timers.pending cannot be written, and the next run starts over", platform => {
  const h = host(platform), c = { ...h.c, pending: join(h.c.home, "../missing/timers.pending") };
  const warnings = applyTimers(c);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toStartWith("cleanup timers were not set up (ENOENT");
  expect(readdirSync(c.home)).toEqual([]);
  expect(h.calls()).toEqual(platform === "linux" ? probes : []);
  mkdirSync(join(c.home, "../missing"));
  expect(applyTimers(c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(platform === "linux" ? units : jobs.map(job => `${job}.plist`));
  expect(h.calls()).toHaveLength(platform === "linux" ? 5 : 2);
  expect(listed(c)).toBe("no file");
});

test("Linux: an edited timer is not enabled even when timers.pending names it", () => {
  const h = host("linux"), edited = join(h.to, units[3]);
  applyTimers(h.c); h.calls();
  writeFileSync(edited, "[Timer]\nOnCalendar=weekly\n");
  writeFileSync(h.c.pending, JSON.stringify([units[3]]));
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(h.calls()).toEqual(always);
  expect(listed(h.c)).toBe("no file");
});

test.each([
  ["was edited", (path: string) => writeFileSync(path, "[Service]\nExecStart=/bin/true\n")],
  ["is a link", (path: string, c: TimerContext) => symlinkSync(join(c.home, "gone"), path)],
])("Linux: a missing timer is neither created nor enabled next to a service that %s, until the service is the installer's again", (_, create) => {
  const h = host("linux"), service = join(h.to, units[2]);
  mkdirSync(h.to, { recursive: true });
  create(service, h.c);
  const warnings = [`${service} was edited and is left as is`, `${units[3]} was not set up: ${service} was edited`];
  expect(applyTimers(h.c)).toEqual(warnings);
  expect(readdirSync(h.to).sort()).toEqual(units.slice(0, 3));
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[1]}`]);
  expect(listed(h.c)).toBe("no file");
  expect(applyTimers(h.c)).toEqual(warnings);
  expect(readdirSync(h.to).sort()).toEqual(units.slice(0, 3));
  expect(h.calls()).toEqual(always);
  rmSync(service);
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[3]}`]);
});

test("Linux: a timer named in timers.pending is not enabled next to an edited service, and the name goes with one warning", () => {
  const h = host("linux"), service = join(h.to, units[2]);
  applyTimers(h.c); h.calls();
  writeFileSync(service, "[Service]\nExecStart=/bin/true\n");
  writeFileSync(h.c.pending, JSON.stringify([units[3], units[1]]));
  expect(applyTimers(h.c)).toEqual([`${service} was edited and is left as is`, `${units[3]} was not set up: ${service} was edited`]);
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[1]}`]);
  expect(listed(h.c)).toBe("no file");
  expect(applyTimers(h.c)).toEqual([`${service} was edited and is left as is`]); // the timer is in place and no name waits
  expect(h.calls()).toEqual(always);
});

test("Linux: a timer of an earlier release is still replaced next to an edited service, whatever timers.pending names", () => {
  const h = host("linux"), service = join(h.to, units[2]);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`systemd/${units[3]}`]) }); h.calls();
  writeFileSync(service, "[Service]\nExecStart=/bin/true\n");
  writeFileSync(h.c.pending, JSON.stringify([units[3]]));
  expect(applyTimers(h.c)).toEqual([`${service} was edited and is left as is`, `${units[3]} was not set up: ${service} was edited`]);
  expect(readFileSync(join(h.to, units[3]), "utf8")).toBe(readFileSync(join(integration, "systemd", units[3]), "utf8"));
  expect(h.calls()).toEqual(always);
  expect(listed(h.c)).toBe("no file");
});

test("Linux: a missing service is created next to an edited timer, which needs it, and nothing is enabled", () => {
  const h = host("linux"), timer = join(h.to, units[3]);
  applyTimers(h.c); h.calls();
  writeFileSync(timer, "[Timer]\nOnCalendar=weekly\n");
  rmSync(join(h.to, units[2]));
  expect(applyTimers(h.c)).toEqual([`${timer} was edited and is left as is`]);
  expect(readFileSync(join(h.to, units[2]), "utf8")).toBe(readFileSync(join(integration, "systemd", units[2]), "utf8"));
  expect(h.calls()).toEqual(always);
});

// What "systemctl --user edit" writes next to a unit, whose file it leaves as it is.
function dropIn(unit: string): string {
  mkdirSync(`${unit}.d`, { recursive: true });
  writeFileSync(join(`${unit}.d`, "override.conf"), "[Service]\nExecStart=\nExecStart=/bin/true\n");
  return `${unit}.d`;
}

test("Linux: a service with a drop-in is the user's: its missing timer is neither created nor enabled until the drop-in is gone", () => {
  const h = host("linux"), service = join(h.to, units[2]);
  applyTimers(h.c);
  const directory = dropIn(service);
  rmSync(join(h.to, units[3])); h.calls();
  expect(applyTimers(h.c)).toEqual([`${service} was edited and is left as is`, `${units[3]} was not set up: ${service} was edited`]);
  expect(readdirSync(h.to).sort()).toEqual([...units.slice(0, 3), `${units[2]}.d`]);
  expect(h.calls()).toEqual(always);
  expect(listed(h.c)).toBe("no file");
  rmSync(directory, { recursive: true });
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[3]}`]);
});

test.each([units[2], units[3]])("Linux: %s of an earlier release that has a drop-in is the user's and is not replaced", name => {
  const h = host("linux"), unit = join(h.to, name);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`systemd/${name}`]) }); h.calls();
  dropIn(unit);
  expect(applyTimers(h.c)).toEqual([`${unit} was edited and is left as is`]);
  expect(readFileSync(unit, "utf8")).toEndWith("# old\n");
  expect(h.calls()).toEqual(always);
});

test.each([[units[2], units.slice(0, 2)], [units[3], units.slice(0, 3)]] as const)("Linux: a drop-in makes %s the user's though the file itself is missing: it is not created, and its pair is not switched on", (name, created) => {
  const h = host("linux"), unit = join(h.to, name);
  dropIn(unit);
  expect(applyTimers(h.c)).toEqual([`${unit} was edited and is left as is`, ...(name === units[2] ? [`${units[3]} was not set up: ${unit} was edited`] : [])]);
  expect(readdirSync(h.to).sort()).toEqual([...created, `${name}.d`].sort());
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[1]}`]);
  expect(listed(h.c)).toBe("no file");
});

test.each([
  ["an empty directory", (path: string) => mkdirSync(path)],
  ["a file", (path: string) => writeFileSync(path, "[Service]\n")],
])("Linux: %s under the name of the drop-ins of a unit is no edit", (_, create) => {
  const h = host("linux");
  mkdirSync(h.to, { recursive: true });
  for (const unit of units) create(join(h.to, `${unit}.d`));
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).filter(name => !name.endsWith(".d")).sort()).toEqual(units);
  expect(h.calls()).toEqual([...always, `systemctl --user enable --now ${units[1]}`, `systemctl --user enable --now ${units[3]}`]);
});

test.skipIf(process.getuid!() === 0)("Linux: drop-ins that cannot be read may be an edit of the user's: nothing is placed or switched on, and the run says why", () => {
  const h = host("linux"), dropIns = join(h.to, `${units[2]}.d`);
  mkdirSync(dropIns, { recursive: true });
  writeFileSync(join(dropIns, "override.conf"), "[Service]\nExecStart=\nExecStart=/bin/mine\n");
  chmodSync(dropIns, 0o100);
  try {
    const warnings = applyTimers(h.c), [before, after] = skipped(h.c, "\n")[0].split("\n");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`${before}EACCES`);
    expect(warnings[0]).toEndWith(after);
    expect(readdirSync(h.to)).toEqual([`${units[2]}.d`]);
    expect(h.calls()).toEqual(probes);
  } finally { chmodSync(dropIns, 0o700); }
});

test("macOS: a directory under the name of drop-ins means nothing to launchd, and the job is set up", () => {
  const h = host("darwin");
  for (const job of jobs) dropIn(join(h.to, `${job}.plist`));
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(jobs.map(job => `launchctl bootstrap gui/501 ${join(h.to, job)}.plist`));
});

test.each(["{", '{"0":"agent-docker-gc.timer"}'])("Linux: timers.pending that is no list of names (%s) names nothing", text => {
  const h = host("linux");
  applyTimers(h.c); h.calls();
  writeFileSync(h.c.pending, text);
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(always);
  expect(listed(h.c)).toBe("no file");
});

// Root reads a file whatever its mode is.
test.each(process.getuid!() === 0 ? [] : ["linux", "darwin"] as const)("%s: timers.pending that may not be read is an error of the timers, and its names wait for a run that can read it", platform => {
  const h = host(platform), names = platform === "linux" ? [units[1], units[3]] : jobs.map(job => `${job}.plist`);
  applyTimers(h.c);
  rmSync(join(h.to, names[0])); h.calls();
  writeFileSync(h.c.pending, JSON.stringify(names));
  chmodSync(h.c.pending, 0);
  const warnings = applyTimers(h.c), [before, after] = skipped(h.c, "\n")[0].split("\n");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toStartWith(`${before}EACCES`);
  expect(warnings[0]).toEndWith(after);
  expect(existsSync(join(h.to, names[0]))).toBe(false);
  expect(h.calls()).toEqual(platform === "linux" ? probes : []);
  chmodSync(h.c.pending, 0o600);
  expect(listed(h.c)).toEqual(names);
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls().filter(call => /enable|bootstrap/.test(call))).toEqual(names.map(name => platform === "linux" ? `systemctl --user enable --now ${name}` : `launchctl bootstrap gui/501 ${join(h.to, name)}`));
  expect(listed(h.c)).toBe("no file");
});

test.each(["linux", "darwin"] as const)("%s: timers.pending that is a link that cannot be followed is an error of the timers: nothing is placed or switched on, and it stays", platform => {
  const h = host(platform);
  symlinkSync("timers.pending", h.c.pending);
  const warnings = applyTimers(h.c), [before, after] = skipped(h.c, "\n")[0].split("\n");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toStartWith(`${before}ELOOP`);
  expect(warnings[0]).toEndWith(after);
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(platform === "linux" ? probes : []);
  expect(readlinkSync(h.c.pending)).toBe("timers.pending");
});

test.each(["my home", "my\thome", "two\nlines", "home(new)", "it's", 'a"b', "a`b", "a$b", "a\\b", "a;b", "a&b", "a|b", "a<b", "a>b", "a*b", "a?b", "a[b", "a{b", "a~b", "a#b", "a!b", "a№b"])("Linux: timers are skipped when the home path has a sign a shell may read its own way (%j)", name => {
  const h = host("linux"), c = { ...h.c, home: join(h.c.home, name) };
  mkdirSync(c.home);
  expect(applyTimers(c)).toEqual(skipped(c, "the units cannot pass this home path to sg"));
  expect(readdirSync(c.home)).toEqual([]);
  expect(h.calls()).toEqual([]);
});

test("Linux: letters and digits of any alphabet and the signs a shell passes as they are make a home path the units can use", () => {
  const h = host("linux"), c = { ...h.c, home: join(h.c.home, "Мой.дом_家-1+2,3:4=5@6%7٣") };
  expect(applyTimers(c)).toEqual([]);
  expect(readdirSync(join(c.home, ".config/systemd/user")).sort()).toEqual(units);
});

test("macOS: whitespace and brackets in the home path are no obstacle", () => {
  const h = host("darwin"), c = { ...h.c, home: join(h.c.home, "my home(new)") };
  account(h.bin, c.home);
  expect(applyTimers(c)).toEqual([]);
  expect(readdirSync(join(c.home, "Library/LaunchAgents")).sort()).toEqual(jobs.map(job => `${job}.plist`));
});

test.each([["linux", ".config"], ["darwin", "Library"]] as const)("%s: an error while the timers are set up is one warning of the usual form", (platform, occupied) => {
  const h = host(platform);
  writeFileSync(join(h.c.home, occupied), "");
  const warnings = applyTimers(h.c), [before, after] = skipped(h.c, "\n")[0].split("\n");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toStartWith(`${before}E`);
  expect(warnings[0]).toContain(join(h.c.home, occupied));
  expect(warnings[0]).toEndWith(after);
  expect(readdirSync(h.c.home)).toEqual([occupied]);
});

test.each([["linux", units[3], units[2]], ["darwin", `${jobs[1]}.plist`, `${jobs[0]}.plist`]] as const)("%s: what lies under a fixed temporary name of a unit, a link or a file, stays and is never written through", (platform, name, other) => {
  const h = host(platform), kept = join(h.c.home, "kept"), all = platform === "linux" ? units : jobs.map(job => `${job}.plist`);
  mkdirSync(h.to, { recursive: true });
  writeFileSync(kept, "kept");
  symlinkSync(kept, join(h.to, `${name}.tmp`));
  writeFileSync(join(h.to, `${other}.tmp`), "mine");
  expect(applyTimers(h.c)).toEqual([]);
  expect([readFileSync(kept, "utf8"), readlinkSync(join(h.to, `${name}.tmp`)), readFileSync(join(h.to, `${other}.tmp`), "utf8")]).toEqual(["kept", kept, "mine"]);
  expect(lstatSync(join(h.to, name)).isFile()).toBe(true);
  for (const unit of all) expect(readFileSync(join(h.to, unit), "utf8")).toBe(readFileSync(join(integration, h.kind, unit), "utf8"));
  expect(readdirSync(h.to).sort()).toEqual([...all, `${name}.tmp`, `${other}.tmp`].sort());
});

test.each([
  ["systemctl is not in PATH", { systemctl: undefined }, []],
  ["systemctl --user does not answer", { systemctl: "exit 1" }, ["systemctl --user show-environment"]],
  ["docker is not in PATH", { docker: undefined }, ["systemctl --user show-environment"]],
])("Linux: timers are skipped when %s", (reason, scripts, calls) => {
  const h = host("linux", scripts);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, reason));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(calls);
});

// The socket of the host of a test is a file next to its home, missing until the test makes it.
function noWay(c: TimerContext): string[] { return skipped(c, `the user may not write to ${c.env.AGENT_DOCKER_SOCKET} and is not in the docker group`); }
test.each([
  ["id names other groups", { id: "echo adm dockerx xdocker" }, probes],
  ["id fails", { id: "echo docker; exit 1" }, probes],
  ["id is not in PATH", { id: undefined }, ["systemctl --user show-environment"]],
])("Linux: timers are skipped when Docker has no socket and %s", (_, scripts, calls) => {
  const h = host("linux", scripts);
  expect(applyTimers(h.c)).toEqual(noWay(h.c));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(calls);
});

test("Linux: a user who may write to the socket of Docker needs no docker group, and nobody needs sg", () => {
  const h = host("linux", { id: "echo adm" });
  writeFileSync(h.c.env.AGENT_DOCKER_SOCKET!, "");
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  expect(h.calls()).toEqual(["systemctl --user show-environment", "systemctl --user daemon-reload", "systemctl --user enable --now agent-docker-cache-gc.timer", "systemctl --user enable --now agent-docker-gc.timer"]);
});

test.skipIf(process.getuid!() === 0)("Linux: a socket of Docker that is there but may not be written is no way in", () => {
  const h = host("linux", { id: "echo adm" });
  writeFileSync(h.c.env.AGENT_DOCKER_SOCKET!, "", { mode: 0o444 });
  expect(applyTimers(h.c)).toEqual(noWay(h.c));
  expect(readdirSync(h.c.home)).toEqual([]);
});

test("Linux: root is let in by the socket of Docker whenever it appears, so the timers are set up without it and without the group", () => {
  const h = host("linux", { id: "echo root" }), c = { ...h.c, uid: 0 };
  expect(applyTimers(c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
  expect(h.calls()).not.toContain("id -nG");
});

// systemctl of a manager whose environment is the file "environment" next to it, a variable in a line as the real one prints it.
const answering = '[ "$2" != show-environment ] || while IFS= read -r line; do printf "%s\\n" "$line"; done < "${0%/*}/environment"';
test.each([
  ["another directory", () => "/elsewhere"],
  ["a directory whose path only starts as the usual one", (home: string) => `${home}/.config-of-mine`],
])("Linux: timers are skipped when XDG_CONFIG_HOME of the user's systemd is %s", (_, value) => {
  const h = host("linux", { systemctl: answering });
  writeFileSync(join(h.bin, "environment"), `HOME=${h.c.home}\nXDG_CONFIG_HOME=${value(h.c.home)}\nLANG=C\n`);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, "systemd reads user units from another directory: XDG_CONFIG_HOME is set for it"));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(["systemctl --user show-environment"]);
});

test("Linux: timers are skipped when the user's systemd works in another home directory, where the same names are other timers", () => {
  const h = host("linux", { systemctl: answering }), other = join(h.bin, "other-home");
  mkdirSync(other);
  writeFileSync(join(h.bin, "environment"), `LANG=C\nHOME=${other}\n`);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, "systemd of the user works in another home directory"));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual(["systemctl --user show-environment"]);
});

test.each([
  ["a link to this one", (home: string, bin: string) => { symlinkSync(home, join(bin, "alias")); return join(bin, "alias"); }],
  ["this one, whose name also begins the name of another", (home: string) => home],
])("Linux: the home directory of the user's systemd that is %s is no obstacle", (_, spell) => {
  const h = host("linux", { systemctl: answering });
  mkdirSync(`${h.c.home}-old`);
  writeFileSync(join(h.bin, "environment"), `OLD_HOME=${h.c.home}-old\nHOME=${spell(h.c.home, h.bin)}\n`);
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

test("Linux: a home directory the user's systemd names but that is not there is another one", () => {
  const h = host("linux", { systemctl: answering });
  writeFileSync(join(h.bin, "environment"), `HOME=${h.c.home}/gone\n`);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, "systemd of the user works in another home directory"));
});

test.each([
  ["~/.config", (home: string) => `${home}/.config`],
  ["~/.config with a slash after it, not there yet", (home: string) => `${home}/.config/`],
  ["~/.config with a slash after it", (home: string) => { mkdirSync(join(home, ".config")); return `${home}/.config/`; }],
  ["~/.config through a link to the home directory", (home: string) => { mkdirSync(join(home, ".config")); symlinkSync(home, `${home}-alias`); return `${home}-alias/.config`; }],
])("Linux: XDG_CONFIG_HOME of the user's systemd that is %s is no obstacle, and neither is that name inside other lines", (_, value) => {
  const h = host("linux", { systemctl: answering });
  writeFileSync(join(h.bin, "environment"), `MY_XDG_CONFIG_HOME=/elsewhere\nNOTE=$'see XDG_CONFIG_HOME=/elsewhere'\nXDG_CONFIG_HOME=${value(h.c.home)}\n`);
  expect(applyTimers(h.c)).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(units);
});

test("Linux: the socket of Docker is looked for at /var/run/docker.sock", () => {
  const h = host("linux", { id: "echo adm" }), c = { ...h.c, env: { PATH: h.c.env.PATH } };
  let open = true;
  try { accessSync("/var/run/docker.sock", constants.W_OK); } catch { open = false; }
  expect(applyTimers(c)).toEqual(open ? [] : skipped(c, "the user may not write to /var/run/docker.sock and is not in the docker group"));
});

test("Linux: what a failing command said is cut to its first 500 signs, so that the warning stays a line the caller can read", () => {
  const h = host("linux", { systemctl: '[ "$2" != enable ] || { i=0; while [ $i -lt 700 ]; do printf "word %s\n" $i >&2; i=$((i+1)); done; exit 1; }' });
  const said = Array.from({ length: 700 }, (_, i) => `word ${i}`).join(" ").slice(0, 500);
  expect(applyTimers(h.c)).toEqual([
    `"systemctl --user enable --now agent-docker-cache-gc.timer" failed: ${said}`,
    `"systemctl --user enable --now agent-docker-gc.timer" failed: ${said}`,
  ]);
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

test("Linux: a daemon-reload that failed is repeated by the next run though every file is the same", () => {
  const h = host("linux", { systemctl: '[ "$2" != daemon-reload ] || [ ! -e "${0%/*}/broken" ] || { echo busy >&2; exit 1; }' });
  writeFileSync(join(h.bin, "broken"), "");
  expect(applyTimers(h.c)).toEqual(['"systemctl --user daemon-reload" failed: busy']);
  rmSync(join(h.bin, "broken")); h.calls();
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual(always);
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
  ["loaded", "", (job: string, file: string) => [`launchctl print gui/501/${job}`, `launchctl bootout gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`], () => []],
  ["not loaded", '[ "$1" != print ] || exit 113', (job: string) => [`launchctl print gui/501/${job}`], (file: string) => [`${file} was updated; its job is not loaded and is left so ("launchctl bootstrap gui/501 ${file}" loads it)`]],
])("macOS: an updated job that is %s is reloaded only if it was loaded, and one left unloaded is reported", (_, launchctl, expected, warnings) => {
  const h = host("darwin", { launchctl }), job = jobs[1], file = join(h.to, `${job}.plist`);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`launchd/${job}.plist`]) }); h.calls();
  expect(applyTimers(h.c)).toEqual(warnings(file));
  expect(readFileSync(file, "utf8")).toBe(readFileSync(join(integration, "launchd", `${job}.plist`), "utf8"));
  expect(h.calls()).toEqual(expected(job, file));
  expect(listed(h.c)).toBe("no file");
  expect(applyTimers(h.c)).toEqual([]); // the file is the same now: nothing to report
  expect(h.calls()).toEqual([]);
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
  ["dscacheutil is not in PATH", { dscacheutil: undefined }],
])("macOS: timers are skipped when %s", (reason, scripts) => {
  const h = host("darwin", scripts);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, reason));
  expect(readdirSync(h.c.home)).toEqual([]);
  expect(h.calls()).toEqual([]);
});

test.each([
  ["works in another home directory, where the same names are other jobs", "echo 'dir: /Users/other'", "launchd of the user works in another home directory"],
  ["has no account", "", "dscacheutil does not name the home directory of the user"],
  ["has an account that cannot be read", "echo failed >&2; exit 1", "dscacheutil does not name the home directory of the user"],
])("macOS: a loaded job is left alone when the user %s, whatever timers.pending names", (_, dscacheutil, reason) => {
  const h = host("darwin", { launchctl: remembering }), names = jobs.map(job => `${job}.plist`);
  applyTimers(h.c); h.calls();
  writeFileSync(h.c.pending, JSON.stringify(names));
  command(h.bin, "dscacheutil", dscacheutil);
  expect(applyTimers(h.c)).toEqual(skipped(h.c, reason));
  expect(h.calls()).toEqual([]);
  expect(listed(h.c)).toEqual(names);
  for (const job of jobs) expect(existsSync(join(h.bin, `loaded-${job}`))).toBe(true);
});

test("macOS: a link to the home directory of the user is that home directory", () => {
  const h = host("darwin"), alias = `${h.c.home}-alias`;
  symlinkSync(h.c.home, alias);
  expect(applyTimers({ ...h.c, home: alias })).toEqual([]);
  expect(readdirSync(h.to).sort()).toEqual(jobs.map(job => `${job}.plist`));
});

test("macOS: a failing launchctl is a warning with the command and what it said", () => {
  const h = host("darwin", { launchctl: 'echo "Bootstrap failed: 5: Input/output error" >&2; exit 5' }), files = jobs.map(job => `${join(h.to, job)}.plist`);
  expect(applyTimers(h.c)).toEqual(files.map(file => `"launchctl bootstrap gui/501 ${file}" failed: Bootstrap failed: 5: Input/output error`));
  expect(readdirSync(h.to).sort()).toEqual(jobs.map(job => `${job}.plist`));
});

test("macOS: a job that is a link is the user's: it stays, with a warning, and is not loaded", () => {
  const h = host("darwin"), link = join(h.to, `${jobs[1]}.plist`);
  mkdirSync(h.to, { recursive: true });
  symlinkSync(join(h.c.home, "gone"), link);
  expect(applyTimers(h.c)).toEqual([`${link} was edited and is left as is`]);
  expect(readlinkSync(link)).toBe(join(h.c.home, "gone"));
  expect(existsSync(join(h.c.home, "gone"))).toBe(false);
  expect(h.calls()).toEqual([`launchctl bootstrap gui/501 ${join(h.to, jobs[0])}.plist`]);
});

test("macOS: a job that was unloaded for an update and could not be loaded again is loaded by the next run", () => {
  const h = host("darwin", { launchctl: remembering }), job = jobs[1], file = join(h.to, `${job}.plist`);
  applyTimers({ ...h.c, release: release(h.c.releases, "old", [`launchd/${job}.plist`]) }); h.calls();
  writeFileSync(join(h.bin, "broken"), "");
  expect(applyTimers(h.c)).toEqual([`"launchctl bootstrap gui/501 ${file}" failed: Bootstrap failed: 5: Input/output error`]);
  expect(h.calls()).toEqual([`launchctl print gui/501/${job}`, `launchctl bootout gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`]);
  expect(listed(h.c)).toEqual([`${job}.plist`]);
  expect(applyTimers(h.c)).toEqual([`"launchctl bootstrap gui/501 ${file}" failed: Bootstrap failed: 5: Input/output error`]);
  expect(h.calls()).toEqual([`launchctl print gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`]);
  expect(listed(h.c)).toEqual([`${job}.plist`]);
  rmSync(join(h.bin, "broken"));
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual([`launchctl print gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`]);
  expect(listed(h.c)).toBe("no file");
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual([]);
});

test("macOS: a job named in timers.pending that is loaded is loaded anew", () => {
  const h = host("darwin", { launchctl: remembering }), job = jobs[0], file = join(h.to, `${job}.plist`);
  applyTimers(h.c); h.calls();
  rmSync(file); // the job stays loaded, so the file created again cannot be loaded at once
  expect(applyTimers(h.c)).toEqual([`"launchctl bootstrap gui/501 ${file}" failed: Bootstrap failed: 5: Input/output error`]);
  expect(h.calls()).toEqual([`launchctl bootstrap gui/501 ${file}`]);
  expect(listed(h.c)).toEqual([`${job}.plist`]);
  expect(applyTimers(h.c)).toEqual([]);
  expect(h.calls()).toEqual([`launchctl print gui/501/${job}`, `launchctl bootout gui/501/${job}`, `launchctl bootstrap gui/501 ${file}`]);
  expect(listed(h.c)).toBe("no file");
});

test("macOS: the names are written down before the first command that changes anything and leave one by one", () => {
  const h = host("darwin", { launchctl: watching }), names = jobs.map(job => `${job}.plist`);
  expect(applyTimers(h.c)).toEqual([]);
  expect(readFileSync(join(h.bin, "seen"), "utf8").trim().split("\n").map(seen => JSON.parse(seen))).toEqual([names, [names[1]]]);
  applyTimers({ ...h.c, release: release(h.c.releases, "next", [`launchd/${names[1]}`]) });
  expect(readFileSync(join(h.bin, "seen"), "utf8").trim().split("\n").slice(2).map(seen => JSON.parse(seen))).toEqual([[names[1]], [names[1]]]);
  expect(listed(h.c)).toBe("no file");
});

test("macOS: an edited job is not loaded even when timers.pending names it", () => {
  const h = host("darwin"), edited = join(h.to, `${jobs[1]}.plist`);
  applyTimers(h.c); h.calls();
  writeFileSync(edited, "<plist/>");
  writeFileSync(h.c.pending, JSON.stringify([`${jobs[1]}.plist`]));
  expect(applyTimers(h.c)).toEqual([`${edited} was edited and is left as is`]);
  expect(h.calls()).toEqual([]);
  expect(listed(h.c)).toBe("no file");
});
