import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { command } from "./fake-macos.ts";
import { inspect, install, launcherBun, paths, source } from "../integration/release.ts";

// Every installer runs as a process of its own, in an empty HOME and with a PATH that holds only git, tar and the lock
// command: the real systemctl, launchctl and docker are out of reach.
const repo = resolve(import.meta.dir, ".."), root = realpathSync(mkdtempSync(join(tmpdir(), "agent-docker-install-")));
const bin = join(root, "bin"), lockf = process.platform === "darwin";
mkdirSync(bin);
for (const name of ["git", "tar", lockf ? "lockf" : "flock"]) symlinkSync(Bun.which(name)!, join(bin, name));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
function directory(kind: string): string { const dir = join(root, `${kind}-${count++}`); mkdirSync(dir); return dir; }
function revision(digit: number): string { return String(digit).repeat(40); }
// An unpacked archive: the real sources under another version number.
function tree(version: string, cli?: string): string {
  const dir = directory("source");
  for (const part of ["src", "integration", "scripts/install.ts"]) cpSync(join(repo, part), join(dir, part), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "agent-docker", version, type: "module" }));
  if (cli) writeFileSync(join(dir, "src/cli.ts"), cli);
  return dir;
}
// Bun keeps its transpiler cache in HOME; without it an empty HOME stays empty.
function installer(source: string, home: string, args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(source, "scripts/install.ts"), ...args], { env: { HOME: home, PATH: bin, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env }, encoding: "utf8", timeout: 60_000 });
}
function layout(home: string) {
  const base = join(home, ".local/share/agent-docker");
  return { base, releases: join(base, "releases"), current: join(base, "current"), record: join(base, "install.json"), pending: join(base, "timers.pending"), lock: join(base, "install.lock"), launcher: join(home, ".local/bin/agent-docker") };
}
function answer(home: string): string { return spawnSync(layout(home).launcher, ["--version"], { env: { PATH: bin }, encoding: "utf8" }).stdout; }
function outcome(p: ReturnType<typeof installer>): string { return p.stdout.split("\n")[0]; }
function mode(path: string): number { return statSync(path).mode & 0o777; }
// A home where the given version is installed from an archive.
function installed(version: string, digit: number): string {
  const home = directory("home"), p = installer(tree(version), home, ["--revision", revision(digit)]);
  if (p.status !== 0) throw new Error(p.stderr);
  return home;
}
// The least a release directory holds; its cli.ts answers --version as a release of that version and revision does.
function bare(dir: string, recorded: string, version: string, cli = `console.log("agent-docker ${version} (${recorded})");\n`): string {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, ".revision"), recorded + "\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(dir, "src/cli.ts"), cli);
  return dir;
}
// Bun runs the index.ts of a directory it is given, so a directory under the name of cli.ts answers like a program.
function cliDirectory(release: string, index: string): string {
  rmSync(join(release, "src/cli.ts"));
  mkdirSync(join(release, "src/cli.ts"));
  writeFileSync(join(release, "src/cli.ts/index.ts"), index);
  return release;
}
function lease(stateDir: string, text = '{"leases":[{"token":"held"}]}', name = "0123456789abcdef0123/feature.json"): string {
  const file = join(stateDir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

test("the first installation from an unpacked archive lays out a release, the link and the launcher", () => {
  const home = directory("home"), l = layout(home), r = revision(1), source = tree("1.1.0");
  mkdirSync(join(source, "node_modules")); writeFileSync(join(source, "node_modules/left.js"), "");
  const p = installer(source, home, ["--revision", r]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`installed ${r} (1.1.0)`);
  expect(p.status).toBe(0);
  const release = join(l.releases, r);
  expect(readFileSync(join(release, ".revision"), "utf8")).toBe(r + "\n");
  expect(existsSync(join(release, "integration/systemd/agent-docker-gc.timer"))).toBe(true);
  expect(existsSync(join(release, "node_modules"))).toBe(false);
  expect(lstatSync(l.current).isSymbolicLink()).toBe(true);
  expect(realpathSync(l.current)).toBe(release);
  expect(readFileSync(l.launcher, "utf8")).toBe(`#!/bin/sh\nexec '${process.execPath}' '${l.current}/src/cli.ts' "$@"\n`);
  expect(mode(l.launcher)).toBe(0o755);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${r})\n`);
  const record = JSON.parse(readFileSync(l.record, "utf8"));
  expect(record).toEqual({ revision: r, version: "1.1.0", release, installed: record.installed });
  expect(Date.parse(record.installed)).toBeGreaterThan(Date.now() - 60_000);
  expect(mode(l.record)).toBe(0o600);
  expect([l.base, l.releases, release].map(mode)).toEqual([0o700, 0o700, 0o700]);
  expect(readdirSync(l.releases)).toEqual([r]);
});

test.each([
  ["no revision", [], "--revision"],
  ["a short revision", ["--revision", "abc123"], "usage"],
  ["a revision without its value", ["--revision"], "usage"],
  ["words after the revision", ["--revision", revision(1), "now"], "usage"],
  ["an unknown argument", ["--force"], "usage"],
])("an archive with %s is refused and leaves nothing on the disk", (_, args, message) => {
  const home = directory("home"), p = installer(tree("1.1.0"), home, args);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(message);
  expect(p.stdout).toBe("");
  expect(readdirSync(home)).toEqual([]);
});

test.each([
  ["a version that is not three numbers", (dir: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2" })), "unexpected version 1.2"],
  ["a recorded revision that is not one", (dir: string) => writeFileSync(join(dir, ".revision"), "main\n"), "unexpected revision main"],
])("a tree with %s is refused and leaves nothing on the disk", (_, spoil, message) => {
  const home = directory("home"), dir = tree("1.1.0");
  spoil(dir);
  const p = installer(dir, home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(message);
  expect(readdirSync(home)).toEqual([]);
});

test("another system is refused and leaves nothing on the disk", () => {
  const home = directory("home"), preload = join(directory("preload"), "platform.ts");
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "freebsd" });\n');
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)], { BUN_OPTIONS: `--preload=${preload}` });
  expect(p.status).toBe(1);
  expect(p.stderr).toBe("agent-docker requires Linux or macOS\n");
  expect(readdirSync(home)).toEqual([]);
});

test.each(["it's", "two\nlines"])("a home with a single quote or a line break in its path (%j) gets no launcher that sh or the next run would misread", name => {
  const home = directory(name);
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toBe("a path with a single quote or a line break cannot be written into the launcher\n");
  expect(readdirSync(home)).toEqual([]);
});

test("install.lock that is a link is refused before the lock is taken, and what it leads to is not created", () => {
  const home = directory("home"), l = layout(home), target = join(directory("elsewhere"), "lock");
  mkdirSync(l.base, { recursive: true });
  symlinkSync(target, l.lock);
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toBe(`${l.lock} is a link; remove it and re-run\n`);
  expect(p.stdout).toBe("");
  expect(existsSync(target)).toBe(false);
  expect(readdirSync(l.base)).toEqual(["install.lock"]);
  expect(existsSync(l.launcher)).toBe(false);
});

test("a missing lock command fails the installation before it starts", () => {
  const home = directory("home"), l = layout(home);
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)], { PATH: directory("empty") });
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(lockf ? "lockf" : "flock");
  expect(existsSync(l.releases) || existsSync(l.launcher)).toBe(false);
});

test("the same revision again changes neither the release nor the record", () => {
  const home = installed("1.1.0", 1), l = layout(home), release = join(l.releases, revision(1));
  const before = [statSync(release).mtimeMs, statSync(l.launcher).mtimeMs, readFileSync(l.record, "utf8")];
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(outcome(p)).toBe(`unchanged ${revision(1)} (1.1.0)`);
  expect(p.status).toBe(0);
  expect([statSync(release).mtimeMs, statSync(l.launcher).mtimeMs, readFileSync(l.record, "utf8")]).toEqual(before);
});

test("an update switches the link and keeps the previous release", () => {
  const home = installed("1.1.0", 1), l = layout(home);
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`updated ${revision(2)} (1.2.0)`);
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(2)));
  expect(readdirSync(l.releases).sort()).toEqual([revision(1), revision(2)]);
  expect(answer(home)).toBe(`agent-docker 1.2.0 (${revision(2)})\n`);
  expect(JSON.parse(readFileSync(l.record, "utf8"))).toMatchObject({ revision: revision(2), version: "1.2.0", release: join(l.releases, revision(2)), previousRelease: join(l.releases, revision(1)) });
  expect(readdirSync(l.base).sort()).toEqual(["current", "install.json", "install.lock", "releases"]);
});

test("another revision of the same version number replaces the installed one", () => {
  const home = installed("1.1.0", 1);
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(2)]))).toBe(`updated ${revision(2)} (1.1.0)`);
});

test.each(["1.1.9", "0.9.9", "1.1.10"])("version %s is never installed over a newer 1.2.0", older => {
  const home = installed("1.2.0", 2), l = layout(home);
  const p = installer(tree(older), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain("a newer version 1.2.0 is installed");
  expect(readdirSync(l.releases)).toEqual([revision(2)]);
  expect(answer(home)).toBe(`agent-docker 1.2.0 (${revision(2)})\n`);
});

test.each(["1.2.1", "1.10.0", "2.0.0"])("version %s is installed over an older 1.2.0", newer => {
  const home = installed("1.2.0", 2);
  expect(outcome(installer(tree(newer), home, ["--revision", revision(3)]))).toBe(`updated ${revision(3)} (${newer})`);
});

test.each(["0123456789abcdef0123/feature.json", "feature.json"])("a lease in %s of the default state directory defers the update and nothing else", name => {
  const home = installed("1.1.0", 1), l = layout(home), next = tree("1.2.0");
  const file = lease(join(home, ".local/state/agent-docker"), undefined, name);
  for (const other of ["installation", "0123456789abcdef0123/feature.lock", "0123456789abcdef0123/feature.json.tmp"]) lease(join(home, ".local/state/agent-docker"), "{", other);
  const p = installer(next, home, ["--revision", revision(2)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toBe(`active lease in ${file}; installation deferred\n`);
  expect(p.stdout).toBe("");
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(1)})\n`);
  expect(JSON.parse(readFileSync(l.record, "utf8")).revision).toBe(revision(1));
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(1)]))).toBe(`unchanged ${revision(1)} (1.1.0)`);
  writeFileSync(file, '{"leases":[]}');
  expect(outcome(installer(next, home, ["--revision", revision(2)]))).toBe(`updated ${revision(2)} (1.2.0)`);
});

test("a lease in AGENT_DOCKER_STATE_DIR defers the update", () => {
  const home = installed("1.1.0", 1), l = layout(home), file = lease(directory("state"));
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)], { AGENT_DOCKER_STATE_DIR: resolve(file, "../..") });
  expect(p.status).toBe(1);
  expect(p.stderr).toBe(`active lease in ${file}; installation deferred\n`);
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
});

test.each(["{", "null", "{}", '{"leases":{}}', '{"leases":""}', '{"leases":null}'])("state that cannot be read (%s) defers the update", text => {
  const home = installed("1.1.0", 1), l = layout(home), file = lease(join(home, ".local/state/agent-docker"), text);
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toBe(`unreadable state in ${file}; installation deferred\n`);
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
});

test("a registry that is a link to a directory is looked into", () => {
  const home = installed("1.1.0", 1), l = layout(home), state = join(home, ".local/state/agent-docker"), file = lease(directory("moved"), undefined, "feature.json");
  mkdirSync(state, { recursive: true });
  symlinkSync(dirname(file), join(state, "0123456789abcdef0123"));
  symlinkSync(join(state, "gone"), join(state, "fedcba9876543210fedc")); // what is not there is passed by
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
  expect(p.stderr).toBe(`active lease in ${join(state, "0123456789abcdef0123/feature.json")}; installation deferred\n`);
  expect(p.status).toBe(1);
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
});

// Root lists a directory whatever its mode is.
test.each([
  ["the state directory is a file", (state: string) => { writeFileSync(state, ""); return state; }],
  ["a registry is a link that cannot be followed", (state: string) => { mkdirSync(state); symlinkSync("loop", join(state, "loop")); return join(state, "loop"); }],
  ...(process.getuid!() === 0 ? [] : [
    ["the state directory cannot be listed", (state: string) => { mkdirSync(state, { mode: 0o300 }); return state; }],
    ["a registry cannot be listed", (state: string) => { mkdirSync(state); mkdirSync(join(state, "0123456789abcdef0123"), { mode: 0o300 }); return join(state, "0123456789abcdef0123"); }],
  ] as const),
])("state that is there but cannot be read (%s) defers the update", (_, create) => {
  const home = installed("1.1.0", 1), l = layout(home), state = join(home, ".local/state/agent-docker");
  mkdirSync(dirname(state), { recursive: true });
  const unreadable = create(state);
  try {
    const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
    expect(p.stderr).toBe(`unreadable state in ${unreadable}; installation deferred\n`);
    expect(p.status).toBe(1);
    expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
  } finally { if (lstatSync(unreadable).isDirectory()) chmodSync(unreadable, 0o700); } // or the cleanup cannot remove it
});

test("a state file that is gone by the time it is read holds no lease", () => {
  const home = installed("1.1.0", 1), registry = join(home, ".local/state/agent-docker/0123456789abcdef0123");
  mkdirSync(registry, { recursive: true });
  symlinkSync(join(registry, "gone"), join(registry, "feature.json")); // listed, and not there when it is opened
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`updated ${revision(2)} (1.2.0)`);
});

test("state directories that are not there are passed by", () => {
  const home = installed("1.1.0", 1);
  expect(outcome(installer(tree("1.2.0"), home, ["--revision", revision(2)], { AGENT_DOCKER_STATE_DIR: join(home, "nowhere") }))).toBe(`updated ${revision(2)} (1.2.0)`);
});

test("a lease defers the first installation too: the state may be of a program installed another way", () => {
  const home = directory("home"), l = layout(home), dir = tree("1.1.0"), file = lease(join(home, ".local/state/agent-docker"));
  const p = installer(dir, home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toBe(`active lease in ${file}; installation deferred\n`);
  expect(p.stdout).toBe("");
  expect(existsSync(l.current) || existsSync(l.launcher) || existsSync(l.record)).toBe(false);
  rmSync(file);
  expect(outcome(installer(dir, home, ["--revision", revision(1)]))).toBe(`installed ${revision(1)} (1.1.0)`);
});

test.each([
  ["leads into a manual clone", (file: string) => writeFileSync(file, '#!/bin/sh\nexec bun "$HOME/projects/agent-docker/src/cli.ts" "$@"\n', { mode: 0o755 })],
  ["is a link", (file: string, l: ReturnType<typeof layout>) => { writeFileSync(file + ".real", `#!/bin/sh\nexec bun '${l.current}/src/cli.ts' "$@"\n`); symlinkSync(file + ".real", file); }],
  ["is a directory", (file: string) => mkdirSync(file)],
  ["names the installed program only in a comment", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\n# exec bun '${l.current}/src/cli.ts' "$@"\nexec bun /opt/agent-docker/src/cli.ts "$@"\n`)],
  ["names it as an argument of another command", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nnice exec bun '${l.current}/src/cli.ts' "$@"\n`)],
  ["runs cli.ts.local", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun '${l.current}/src/cli.ts.local' "$@"\n`)],
  ["runs the installed program with a shell", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec /bin/sh '${l.current}/src/cli.ts' "$@"\n`)],
  ["runs it with a program whose name only ends like bun", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec /opt/notbun ${l.current}/src/cli.ts "$@"\n`)],
  ["runs it with a program whose name only starts like bun", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec '/opt/bunx' '${l.current}/src/cli.ts' "$@"\n`)],
  ["runs it with a program whose name only starts like bun.exe", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec /opt/bun.exe.old ${l.current}/src/cli.ts "$@"\n`)],
  ["runs it with a program whose name is bun and any sign and exe", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec "/opt/bun-exe" "${l.current}/src/cli.ts" "$@"\n`)],
  ["runs it with a program that only lies in a directory named bun", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec "/opt/bun/node" "${l.current}/src/cli.ts" "$@"\n`)],
  ["runs it with a program whose name is bun only after a quote", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec /opt/x'bun ${l.current}/src/cli.ts "$@"\n`)],
  ["runs a file of a name one sign away", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun '${l.current}/src/cli-ts' "$@"\n`)],
  ["runs a file that only ends like the installed program", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun /mnt${l.current}/src/cli.ts "$@"\n`)],
  ["passes words of its own after the arguments", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun '${l.current}/src/cli.ts' "$@" --json\n`)],
  ["does not pass the arguments", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun '${l.current}/src/cli.ts'\n`)],
  ["has the path in two lines", (file: string, l: ReturnType<typeof layout>) => writeFileSync(file, `#!/bin/sh\nexec bun\n'${l.current}/src/cli.ts' "$@"\n`)],
])("a launcher that %s is refused and left alone", (_, create) => {
  const home = directory("home"), l = layout(home);
  mkdirSync(dirname(l.launcher), { recursive: true });
  create(l.launcher, l);
  const before = lstatSync(l.launcher);
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(`${l.launcher} is not managed by this installer`);
  expect(lstatSync(l.launcher)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs, mode: before.mode });
  expect(existsSync(l.base)).toBe(false);
});

test.each([
  ["a plain directory", (l: ReturnType<typeof layout>) => mkdirSync(l.current)],
  ["a link out of releases", (l: ReturnType<typeof layout>) => symlinkSync(tree("1.0.0"), l.current)],
  ["a link below a release", (l: ReturnType<typeof layout>) => { mkdirSync(join(l.releases, "x/y"), { recursive: true }); symlinkSync(join(l.releases, "x/y"), l.current); }],
  ["a dangling link", (l: ReturnType<typeof layout>) => symlinkSync(join(l.releases, revision(9)), l.current)],
  ["a link to a release under a name of the user's", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, "mine"), revision(9), "1.0.0"), l.current)],
  ["a link to a directory named by what its .revision holds, which is no revision", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, "g".repeat(40)), "g".repeat(40), "1.0.0"), l.current)],
  ["a link to a directory named by a revision and a letter before it", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, "a" + revision(9)), "a" + revision(9), "1.0.0"), l.current)],
  ["a link to a directory named by a revision and a letter after it", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, revision(9) + "a"), revision(9) + "a", "1.0.0"), l.current)],
  ["a link into a staging directory", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, `.staging-${revision(9)}-1`), revision(9), "1.0.0"), l.current)],
  ["a link to a release named by another revision than its .revision holds", (l: ReturnType<typeof layout>) => symlinkSync(bare(join(l.releases, revision(9)), revision(8), "1.0.0"), l.current)],
  ["a link to a release without .revision", (l: ReturnType<typeof layout>) => { symlinkSync(bare(join(l.releases, revision(9)), revision(9), "1.0.0"), l.current); rmSync(join(l.releases, revision(9), ".revision")); }],
  ["a link to a release that reaches src through a link", (l: ReturnType<typeof layout>) => {
    const release = bare(join(l.releases, revision(9)), revision(9), "1.0.0");
    rmSync(join(release, "src"), { recursive: true });
    symlinkSync(join(bare(directory("copy"), revision(9), "1.0.0"), "src"), join(release, "src"));
    symlinkSync(release, l.current);
  }],
  ["a link to a release that reaches cli.ts through a link", (l: ReturnType<typeof layout>) => {
    const release = bare(join(l.releases, revision(9)), revision(9), "1.0.0");
    rmSync(join(release, "src/cli.ts"));
    symlinkSync(join(bare(directory("copy"), revision(9), "1.0.0"), "src/cli.ts"), join(release, "src/cli.ts"));
    symlinkSync(release, l.current);
  }],
  ["a link to a release whose cli.ts is a directory with a program inside", (l: ReturnType<typeof layout>) => symlinkSync(cliDirectory(bare(join(l.releases, revision(9)), revision(9), "1.0.0"), `console.log("agent-docker 1.0.0 (${revision(9)})");\n`), l.current)],
])("current that is %s is refused without changes", (_, create) => {
  const home = directory("home"), l = layout(home);
  mkdirSync(l.base, { recursive: true });
  create(l);
  const before = readdirSync(l.base, { recursive: true });
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(`${l.current} does not lead to a release in ${l.releases}; this installation is not managed by this installer`);
  expect(readdirSync(l.base, { recursive: true })).toEqual(before);
  expect(existsSync(l.launcher)).toBe(false);
});

test("an installation of five old releases that know no --version is updated, and they stay", () => {
  const home = directory("home"), l = layout(home), old = [3, 4, 5, 6, 7].map(revision);
  for (const r of old) bare(join(l.releases, r), r, "1.0.0", 'console.error("unknown command --version"); process.exit(2);\n');
  symlinkSync(join(l.releases, old[2]), l.current);
  mkdirSync(dirname(l.launcher), { recursive: true });
  writeFileSync(l.launcher, `#!/bin/sh\nexec '${process.execPath}' '${l.current}/src/cli.ts' "$@"\n`, { mode: 0o755 });
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`updated ${revision(1)} (1.1.0)`);
  expect(readdirSync(l.releases).sort()).toEqual([revision(1), ...old]);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(1)})\n`);
  expect(JSON.parse(readFileSync(l.record, "utf8")).previousRelease).toBe(join(l.releases, old[2]));
});

test("a home reached through a link is installed into and updated", () => {
  const home = join(directory("links"), "home"), l = layout(home);
  symlinkSync(directory("home"), home);
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(1)]))).toBe(`installed ${revision(1)} (1.1.0)`);
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(1)]))).toBe(`unchanged ${revision(1)} (1.1.0)`);
  cpSync(join(l.releases, revision(1)), join(l.releases, revision(2)), { recursive: true }); // a complete release that is already there
  writeFileSync(join(l.releases, revision(2), ".revision"), revision(2) + "\n");
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(2)]))).toBe(`updated ${revision(2)} (1.1.0)`);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(2)})\n`);
});

test("what an interrupted build left behind is removed, never taken for a release", () => {
  const home = directory("home"), l = layout(home), r = revision(1), left = join(l.releases, `.staging-${r}-1`);
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, "half-written"), "");
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", r]))).toBe(`installed ${r} (1.1.0)`);
  expect(readdirSync(l.releases)).toEqual([r]);
  expect(existsSync(join(l.releases, r, "half-written"))).toBe(false);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${r})\n`);
});

test("only directories of the installer's own staging form are removed from releases", () => {
  const home = directory("home"), l = layout(home), r = revision(1);
  const own = [`.staging-${r}-1`, `.staging-${revision(2)}-4194304`];
  const kept = [".staging-backup", `.staging-${r}`, `.staging-${r}-`, `.staging-${r}-1.bak`, `.staging-${r}-pid`, `.staging-${r.slice(1)}-1`, `.staging-${r.toUpperCase().replace(/1/g, "A")}-1`, `my.staging-${r}-1`];
  for (const name of [...own, ...kept]) { mkdirSync(join(l.releases, name), { recursive: true }); writeFileSync(join(l.releases, name, "file"), ""); }
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", r]))).toBe(`installed ${r} (1.1.0)`);
  expect(readdirSync(l.releases).sort()).toEqual([...kept, r].sort());
  for (const name of kept) expect(readdirSync(join(l.releases, name))).toEqual(["file"]);
});

test("what an interrupted switch left behind does not get in the way, and a file under a fixed temporary name stays", () => {
  const home = directory("home"), l = layout(home), r = revision(1);
  mkdirSync(dirname(l.launcher), { recursive: true }); mkdirSync(l.base, { recursive: true });
  symlinkSync(join(l.releases, "gone"), l.current + ".next");
  writeFileSync(l.launcher + ".tmp", "mine", { mode: 0o600 });
  writeFileSync(l.record + ".tmp", "mine", { mode: 0o644 });
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", r]))).toBe(`installed ${r} (1.1.0)`);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${r})\n`);
  expect([mode(l.launcher), mode(l.record)]).toEqual([0o755, 0o600]);
  expect([l.launcher, l.record].map(path => [readFileSync(path + ".tmp", "utf8"), mode(path + ".tmp")])).toEqual([["mine", 0o600], ["mine", 0o644]]);
  expect(readdirSync(l.base).sort()).toEqual(["current", "install.json", "install.json.tmp", "install.lock", "releases"]);
  expect(readdirSync(dirname(l.launcher)).sort()).toEqual(["agent-docker", "agent-docker.tmp"]);
});

test("a link under a fixed temporary name stays and is never written through", () => {
  const home = directory("home"), l = layout(home), r = revision(1), kept = join(directory("elsewhere"), "kept");
  mkdirSync(dirname(l.launcher), { recursive: true }); mkdirSync(l.base, { recursive: true });
  writeFileSync(kept, "kept", { mode: 0o600 });
  symlinkSync(kept, l.launcher + ".tmp"); symlinkSync(kept + ".gone", l.record + ".tmp");
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", r]))).toBe(`installed ${r} (1.1.0)`);
  expect([readFileSync(kept, "utf8"), mode(kept), existsSync(kept + ".gone")]).toEqual(["kept", 0o600, false]);
  expect([readlinkSync(l.launcher + ".tmp"), readlinkSync(l.record + ".tmp")]).toEqual([kept, kept + ".gone"]);
  expect([l.launcher, l.record].map(path => lstatSync(path).isFile())).toEqual([true, true]);
  expect([mode(l.launcher), mode(l.record)]).toEqual([0o755, 0o600]);
  expect(readdirSync(dirname(l.launcher)).sort()).toEqual(["agent-docker", "agent-docker.tmp"]);
});

test.each([
  ['console.log("agent-docker 1.1.0 (unknown)");', `answers "agent-docker 1.1.0 (unknown)" instead of "agent-docker 1.1.0 (${revision(1)})"`],
  ['console.error("broken"); process.exit(3);', "--version failed: broken"],
])("a release that does not answer with its version and revision is not published", (cli, message) => {
  const home = directory("home"), l = layout(home);
  const p = installer(tree("1.1.0", cli), home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(message);
  expect(readdirSync(l.releases)).toEqual([]);
  expect(existsSync(l.current) || existsSync(l.launcher)).toBe(false);
});

// A program that answers as release 1.2.0 of revision 2 does and leaves a mark that it was run.
const executed = `require("node:fs").writeFileSync(process.env.HOME + "/executed", ""); console.log("agent-docker 1.2.0 (${revision(2)})");\n`;
test.each([
  ["an empty directory", (release: string) => mkdirSync(release, { recursive: true })],
  ["a link to a complete release", (release: string, complete: string) => { mkdirSync(dirname(release), { recursive: true }); symlinkSync(complete, release); }],
  ["a dangling link", (release: string) => { mkdirSync(dirname(release), { recursive: true }); symlinkSync(release + ".gone", release); }],
  ["a release that answers with another revision", (release: string, complete: string) => { cpSync(complete, release, { recursive: true }); writeFileSync(join(release, ".revision"), revision(3) + "\n"); }],
  ["a release that answers with another version", (release: string, complete: string) => { cpSync(complete, release, { recursive: true }); writeFileSync(join(release, "package.json"), JSON.stringify({ version: "1.2.1" })); }],
  ["a directory that reaches src through a link to a complete copy", (release: string) => {
    const copy = bare(directory("copy"), revision(2), "1.2.0", executed);
    rmSync(join(bare(release, revision(2), "1.2.0"), "src"), { recursive: true });
    symlinkSync(join(copy, "src"), join(release, "src"));
  }],
  ["a directory that reaches cli.ts through a link to a complete copy", (release: string) => {
    const copy = bare(directory("copy"), revision(2), "1.2.0", executed);
    rmSync(join(bare(release, revision(2), "1.2.0"), "src/cli.ts"));
    symlinkSync(join(copy, "src/cli.ts"), join(release, "src/cli.ts"));
  }],
  ["a directory without .revision whose program answers as the release", (release: string) => rmSync(join(bare(release, revision(2), "1.2.0", executed), ".revision"))],
  ["a directory whose cli.ts is a directory with a program inside that answers as the release", (release: string) => cliDirectory(bare(release, revision(2), "1.2.0"), executed)],
])("a release directory that is %s is refused and never repaired", (_, create) => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(2), release = join(l.releases, r);
  create(release, join(layout(installed("1.2.0", 2)).releases, r));
  const before = [lstatSync(release).ino, existsSync(release) && readdirSync(release).sort(), readFileSync(l.record, "utf8")];
  const p = installer(tree("1.2.0"), home, ["--revision", r]);
  expect(p.stderr).toBe(`${release} is not a complete release of ${r}; remove it and re-run\n`);
  expect(p.status).toBe(1);
  expect(existsSync(join(home, "executed"))).toBe(false); // refused before anything from it is run
  expect([lstatSync(release).ino, existsSync(release) && readdirSync(release).sort(), readFileSync(l.record, "utf8")]).toEqual(before);
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(1)})\n`);
});

test("a release directory that is there and complete is taken as it is", () => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(2), release = join(l.releases, r);
  cpSync(join(layout(installed("1.2.0", 2)).releases, r), release, { recursive: true });
  writeFileSync(join(release, "mark"), "");
  expect(outcome(installer(tree("1.2.0"), home, ["--revision", r]))).toBe(`updated ${r} (1.2.0)`);
  expect(existsSync(join(release, "mark"))).toBe(true);
});

// The installer cannot be killed at a chosen step, so the states such a kill leaves are made by hand.
test.each([
  ["publishing the release", ["current", "install.json"], true, "installed"],
  ["switching the link", ["install.json"], true, "unchanged"],
  ["writing the launcher", ["install.json"], false, "unchanged"],
])("a run interrupted right after %s is completed by the next one", (_, missing, noLauncher, action) => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(1);
  for (const name of missing) rmSync(join(l.base, name));
  if (noLauncher) rmSync(l.launcher);
  const p = installer(tree("1.1.0"), home, ["--revision", r]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`${action} ${r} (1.1.0)`);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${r})\n`);
  expect(JSON.parse(readFileSync(l.record, "utf8"))).toMatchObject({ revision: r, version: "1.1.0" });
});

test("an update interrupted right after publishing the release or switching the link is completed by the next run", () => {
  const home = installed("1.1.0", 1), l = layout(home), next = tree("1.2.0");
  const file = lease(join(home, ".local/state/agent-docker"));
  expect(installer(next, home, ["--revision", revision(2)]).status).toBe(1); // published, not switched
  rmSync(file);
  expect(outcome(installer(next, home, ["--revision", revision(2)]))).toBe(`updated ${revision(2)} (1.2.0)`);
  writeFileSync(l.record, JSON.stringify({ revision: revision(1) })); // switched, the record is of the old release
  expect(outcome(installer(next, home, ["--revision", revision(2)]))).toBe(`unchanged ${revision(2)} (1.2.0)`);
  expect(JSON.parse(readFileSync(l.record, "utf8"))).toMatchObject({ revision: revision(2), version: "1.2.0" });
  expect(answer(home)).toBe(`agent-docker 1.2.0 (${revision(2)})\n`);
});

test("a launcher of the installer's own form is written again for the bun that runs the installer", () => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(1), source = tree("1.1.0"), other = join(home, "other/bun");
  const written = (bun: string) => `#!/bin/sh\nexec '${bun}' '${l.current}/src/cli.ts' "$@"\n`;
  mkdirSync(dirname(other)); symlinkSync(process.execPath, other);
  for (const bun of [join(home, "gone/bun"), other]) {
    writeFileSync(l.launcher, written(bun));
    expect(outcome(installer(source, home, ["--revision", r]))).toBe(`unchanged ${r} (1.1.0)`);
    expect(readFileSync(l.launcher, "utf8")).toBe(written(process.execPath));
  }
  expect(readdirSync(dirname(l.launcher))).toEqual(["agent-docker"]);
});

test.each([
  ["with a line of its own", (bun: string, cli: string) => `#!/bin/sh\nexport LANG=C\nexec '${bun}' '${cli}' "$@"\n`],
  ["with other spaces and quotes", (bun: string, cli: string) => `#!/bin/sh\n\texec  "${bun}"\t"${cli}"  "$@"  \n`],
  ["without quotes", (bun: string, cli: string) => `#!/bin/sh\nexec ${bun} ${cli} "$@"\n`],
  ["for the bun.exe that the npm package of Bun brings on every system", (_: string, cli: string, other: string) => `#!/bin/sh\nexec '${other}.exe' '${cli}' "$@"\n# by hand\n`],
  ["under another interpreter line", (bun: string, cli: string) => `#!/bin/sh -e\nexec '${bun}' '${cli}' "$@"\n`],
  ["without the last line break", (bun: string, cli: string) => `#!/bin/sh\nexec '${bun}' '${cli}' "$@"`],
  ["for another bun, with a line of its own", (_: string, cli: string, other: string) => `#!/bin/sh\nexec '${other}' '${cli}' "$@"\n# by hand\n`],
])("a launcher %s that runs the installed program stays as it is", (_, text) => {
  const home = installed("1.1.0", 1), l = layout(home), other = join(home, "other/bun");
  mkdirSync(dirname(other)); symlinkSync(process.execPath, other); symlinkSync(process.execPath, other + ".exe");
  const own = text(process.execPath, `${l.current}/src/cli.ts`, other);
  writeFileSync(l.launcher, own);
  const p = installer(tree("1.2.0"), home, ["--revision", revision(2)]);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`updated ${revision(2)} (1.2.0)`);
  expect(readFileSync(l.launcher, "utf8")).toBe(own);
});

test.each([
  ["answers with something else", (l: ReturnType<typeof layout>) => `#!/bin/sh\n[ "$1" != --version ] || { echo agent-docker 0.0.1; exit 0; }\nexec '${process.execPath}' '${l.current}/src/cli.ts' "$@"\n`, () => 'it answers "agent-docker 0.0.1" instead'],
  ["cannot start its bun", (l: ReturnType<typeof layout>) => `#!/bin/sh\nexec bun '${l.current}/src/cli.ts' "$@"\n`, (l: ReturnType<typeof layout>) => `it answers "${l.launcher} --version failed: `],
])("a launcher of another form that %s is refused, and nothing is written over it", (_, text, said) => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(2), record = readFileSync(l.record, "utf8");
  writeFileSync(l.launcher, text(l));
  expect(realpathSync(l.current)).toBe(join(l.releases, revision(1)));
  for (let run = 0; run < 2; run++) { // the link is switched by the first run; the second one finds it switched
    const p = installer(tree("1.2.0"), home, ["--revision", r]);
    expect(p.status).toBe(1);
    expect(p.stdout).toBe("");
    expect(p.stderr).toStartWith(`${l.launcher} does not run the installed release (${said(l)}`);
    expect(p.stderr).toEndWith(`instead of "agent-docker 1.2.0 (${r})"); fix or remove it and re-run\n`);
    expect([readFileSync(l.launcher, "utf8"), readFileSync(l.record, "utf8"), realpathSync(l.current)]).toEqual([text(l), record, join(l.releases, r)]);
  }
  rmSync(l.launcher);
  expect(outcome(installer(tree("1.2.0"), home, ["--revision", r]))).toBe(`unchanged ${r} (1.2.0)`);
  expect(answer(home)).toBe(`agent-docker 1.2.0 (${r})\n`);
  expect(JSON.parse(readFileSync(l.record, "utf8")).revision).toBe(r);
});

test("a second installer refuses at once while the first one holds the lock", async () => {
  const home = directory("home"), l = layout(home);
  mkdirSync(l.base, { recursive: true });
  const holder = Bun.spawn([...(lockf ? ["lockf", "-k"] : ["flock", "--exclusive"]), l.lock, process.execPath, "-e", "console.log('held'); for await (const _ of Bun.stdin.stream()) {}"], { env: { PATH: bin }, stdin: "pipe", stdout: "pipe" });
  try {
    expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toBe("held\n");
    const started = Date.now(), p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
    expect(p.status).toBe(1);
    expect(p.stderr).toEndWith("another agent-docker installation is running\n"); // the real lockf of macOS says its own line first
    expect(p.stdout).toBe("");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(readdirSync(l.base)).toEqual(["install.lock"]);
    expect(existsSync(l.launcher)).toBe(false);
  } finally { holder.stdin.end(); await holder.exited; }
  expect(outcome(installer(tree("1.1.0"), home, ["--revision", revision(1)]))).toBe(`installed ${revision(1)} (1.1.0)`);
});

function git(dir: string, ...args: string[]): string {
  const p = spawnSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test", ...args], { env: { HOME: dir, PATH: bin }, encoding: "utf8" });
  if (p.status !== 0) throw new Error(p.stderr);
  return p.stdout.trim();
}
function clone(): { dir: string; head: string } {
  const dir = tree("1.1.0");
  git(dir, "init", "--quiet"); git(dir, "add", "--all"); git(dir, "commit", "--quiet", "--message", "release");
  return { dir, head: git(dir, "rev-parse", "HEAD") };
}

test("a clone installs its HEAD", () => {
  const home = directory("home"), l = layout(home), { dir, head } = clone();
  const p = installer(dir, home);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`installed ${head} (1.1.0)`);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${head})\n`);
  expect(readdirSync(join(l.releases, head)).sort()).toEqual([".revision", "integration", "package.json", "scripts", "src"]);
  expect(outcome(installer(dir, home, ["--revision", head]))).toBe(`unchanged ${head} (1.1.0)`);
});

test("the launcher starts bun by its path in PATH when that is the bun that runs the installer, and the next run leaves it", () => {
  const home = directory("home"), l = layout(home), stable = directory("stable"), source = tree("1.1.0"), args = ["--revision", revision(1)];
  const written = (bun: string) => `#!/bin/sh\nexec '${bun}' '${l.current}/src/cli.ts' "$@"\n`;
  symlinkSync(process.execPath, join(stable, "bun"));
  const env = { PATH: `${stable}:${bin}` };
  expect(outcome(installer(source, home, args, env))).toBe(`installed ${revision(1)} (1.1.0)`);
  expect(readFileSync(l.launcher, "utf8")).toBe(written(join(stable, "bun")));
  const { ino } = statSync(l.launcher);
  expect(outcome(installer(source, home, args, env))).toBe(`unchanged ${revision(1)} (1.1.0)`);
  expect(statSync(l.launcher).ino).toBe(ino);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(1)})\n`);
});

test.each([
  ["is another program", (dir: string) => command(dir, "bun", "exit 1")],
  ["is a link to nothing", (dir: string) => symlinkSync(join(dir, "gone"), join(dir, "bun"))],
  ["is not there", () => {}],
])("the launcher starts the very bun that runs the installer when bun in PATH %s", (_, create) => {
  const dir = directory("path");
  create(dir);
  expect(launcherBun(`${dir}:${bin}`, process.execPath)).toBe(process.execPath);
});

test("the temporary directory bun --bun run puts first in PATH is no place to start bun from", () => {
  const temporary = join(directory("tmp"), "bun-node-744846f84"), stable = directory("stable");
  mkdirSync(temporary);
  for (const dir of [temporary, stable]) symlinkSync(process.execPath, join(dir, "bun"));
  expect(launcherBun(`${temporary}:${stable}`, process.execPath)).toBe(join(stable, "bun"));
  expect(launcherBun(temporary, process.execPath)).toBe(process.execPath);
});

// The next run knows a launcher of its own by the name of the program it starts.
const refusedName = /and a launcher is taken for this installer's only while it starts a program named bun or bun\.exe; run the installer with such a bun$/;
test.each(["/opt/bun-1.4.2", "/opt/tools/bunx", "/opt/bun.exe.old", "/opt/bun/node"])("a bun that runs under another name (%s) is refused before the first change: its launcher would not be known by the next run", bun => {
  const home = directory("home"), p = paths(home, {}), s = source(tree("1.1.0"), revision(1));
  expect(() => inspect(p, s, bun)).toThrow(refusedName);
  expect(() => install(p, s, bun)).toThrow(`bun runs as ${bun}, `);
  expect(readdirSync(home)).toEqual([]);
});

test("a launcher written for another bun is not rewritten for a bun that runs under another name", () => {
  const home = directory("home"), l = layout(home), p = paths(home, {}), s = source(tree("1.1.0"), revision(1));
  expect(installer(s.dir, home, ["--revision", revision(1)]).status).toBe(0);
  const written = `#!/bin/sh\nexec '/gone/bun' '${l.current}/src/cli.ts' "$@"\n`;
  writeFileSync(l.launcher, written);
  expect(() => inspect(p, s, "/opt/bun-1.4.2")).toThrow(refusedName);
  expect(readFileSync(l.launcher, "utf8")).toBe(written);
});

test.each(["bun", "bun.exe"])("a bun named %s and a launcher that stays as it is are no obstacle", name => {
  const home = directory("home"), l = layout(home), p = paths(home, {}), s = source(tree("1.1.0"), revision(1));
  expect(inspect(p, s, `/opt/${name}`)).toBeUndefined();
  // A launcher of another form is known and never rewritten, so the name of this bun does not matter to it.
  mkdirSync(dirname(l.launcher), { recursive: true });
  writeFileSync(l.launcher, `#!/bin/sh\nexec bun ${l.current}/src/cli.ts "$@"\n`);
  expect(inspect(p, s, "/opt/bun-1.4.2")).toBeUndefined();
});

test("a clone is archived at the revision it was read at, wherever HEAD has moved since", () => {
  const home = directory("home"), p = paths(home, {}), { dir, head } = clone(), read = source(dir, undefined);
  writeFileSync(join(dir, "src/later.ts"), ""); git(dir, "add", "--all"); git(dir, "commit", "--quiet", "--message", "later");
  expect(install(p, read, process.execPath)).toMatchObject({ action: "installed", revision: head });
  expect(readdirSync(join(p.releases, head, "src")).sort()).toEqual(readdirSync(join(repo, "src")).sort());
});

test("a .revision the archive of a clone brings along fails the installation and is not written through", () => {
  const home = directory("home"), l = layout(home), dir = tree("1.1.0"), outside = join(directory("elsewhere"), "revision");
  writeFileSync(outside, "kept");
  symlinkSync(outside, join(dir, ".revision"));
  git(dir, "init", "--quiet"); git(dir, "add", "--all"); git(dir, "commit", "--quiet", "--message", "release");
  const p = installer(dir, home);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain("EEXIST");
  expect(readFileSync(outside, "utf8")).toBe("kept");
  expect(readdirSync(l.releases)).toEqual([]);
});

test("a clone refuses a revision other than its HEAD", () => {
  const home = directory("home"), { dir, head } = clone();
  const p = installer(dir, home, ["--revision", revision(1)]);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain(`--revision ${revision(1)} does not match ${head}`);
  expect(readdirSync(home)).toEqual([]);
});

test.each([
  ["an uncommitted edit", (dir: string) => writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.1.1" }))],
  ["an untracked file", (dir: string) => writeFileSync(join(dir, "src/extra.ts"), "")],
])("a clone with %s is refused", (_, change) => {
  const home = directory("home"), { dir } = clone();
  change(dir);
  const p = installer(dir, home);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain("uncommitted changes");
  expect(readdirSync(home)).toEqual([]);
});

test("the installer of the installed release finds its own revision", () => {
  const home = installed("1.1.0", 1), l = layout(home), r = revision(1);
  const p = installer(l.current, home);
  expect(p.stderr).toBe("");
  expect(outcome(p)).toBe(`unchanged ${r} (1.1.0)`);
  expect(installer(l.current, home, ["--revision", revision(2)]).stderr).toContain(`--revision ${revision(2)} does not match ${r}`);
});

test("a copy of a release installs into an empty home", () => {
  const home = directory("home"), copy = directory("copy"), r = revision(1);
  cpSync(join(layout(installed("1.1.0", 1)).releases, r), copy, { recursive: true });
  expect(outcome(installer(copy, home))).toBe(`installed ${r} (1.1.0)`);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${r})\n`);
});

test("a .revision of the source that is a link is neither copied into the release nor written through", () => {
  const home = directory("home"), l = layout(home), r = revision(1), dir = tree("1.1.0"), outside = join(directory("elsewhere"), "revision");
  writeFileSync(outside, r); // without the line break the installer ends its own with
  symlinkSync(outside, join(dir, ".revision"));
  expect(outcome(installer(dir, home))).toBe(`installed ${r} (1.1.0)`);
  expect(readFileSync(outside, "utf8")).toBe(r);
  expect(lstatSync(join(l.releases, r, ".revision")).isFile()).toBe(true);
  expect(readFileSync(join(l.releases, r, ".revision"), "utf8")).toBe(r + "\n");
});

test("install says what it did", () => {
  const home = directory("home"), state = join(home, ".local/state/agent-docker"), p = paths(home, { AGENT_DOCKER_STATE_DIR: join(home, "elsewhere") });
  expect(p).toEqual({ ...layout(home), stateDirs: [state, join(home, "elsewhere")] });
  expect(paths(home, { AGENT_DOCKER_STATE_DIR: state + "/" }).stateDirs).toEqual([state]);
  expect(paths(home, {}).stateDirs).toEqual([state]);
  const archive = tree("1.1.0");
  expect(source(archive, revision(1))).toEqual({ dir: archive, revision: revision(1), version: "1.1.0", kind: "archive" });
  expect(install(p, source(archive, revision(1)), process.execPath)).toStrictEqual({ action: "installed", revision: revision(1), version: "1.1.0" });
  expect(install(p, source(tree("1.2.0"), revision(2)), process.execPath)).toStrictEqual({ action: "updated", revision: revision(2), version: "1.2.0" });
  const release = join(p.releases, revision(2));
  expect(source(release, undefined)).toEqual({ dir: release, revision: revision(2), version: "1.2.0", kind: "release" });
  expect(install(p, source(release, undefined), process.execPath)).toStrictEqual({ action: "unchanged", revision: revision(2), version: "1.2.0" });
});

// Like the real CLI, which starts its children by the real path of its own release.
const waiting = `import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { versionLine } from "./version.ts";
const [action] = process.argv.slice(2), cli = realpathSync(import.meta.path);
if (action === "--version") console.log(versionLine());
else if (action === "_late") console.log("v1");
else {
  writeFileSync(process.env.STARTED!, "");
  while (!existsSync(process.env.FINISH!)) await Bun.sleep(20);
  process.exitCode = spawnSync(process.execPath, [cli, "_late"], { stdio: "inherit" }).status ?? 1;
}
`;

test("a process started before an update finishes on its own release", async () => {
  const home = directory("home"), l = layout(home), started = join(home, "started"), finish = join(home, "finish");
  expect(outcome(installer(tree("1.1.0", waiting), home, ["--revision", revision(1)]))).toBe(`installed ${revision(1)} (1.1.0)`);
  const old = Bun.spawn([l.launcher], { env: { PATH: bin, STARTED: started, FINISH: finish }, stdout: "pipe", stderr: "inherit" });
  try {
    for (let i = 0; !existsSync(started); i++) { if (i > 500) throw new Error("the old process did not start"); await Bun.sleep(20); }
    expect(outcome(installer(tree("1.2.0"), home, ["--revision", revision(2)]))).toBe(`updated ${revision(2)} (1.2.0)`);
    expect(old.exitCode).toBeNull();
    expect(answer(home)).toBe(`agent-docker 1.2.0 (${revision(2)})\n`);
    writeFileSync(finish, "");
    expect(await old.exited).toBe(0);
    expect(await new Response(old.stdout).text()).toBe("v1\n");
  } finally { old.kill("SIGKILL"); }
});

test("what the timers report is printed as warning lines and does not fail the installation", () => {
  const home = directory("home"), p = installer(tree("1.1.0"), home, ["--revision", revision(1)]);
  expect(p.stdout).toBe(`installed ${revision(1)} (1.1.0)\nwarning: cleanup timers were not set up (${lockf ? "launchctl" : "systemctl"} is not in PATH); run "agent-docker gc --apply" by hand, and "bun ${home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later\n`);
  expect(p.stderr).toBe("");
  expect(p.status).toBe(0);
});

test("the timers are set up by the first run and brought back by the installer of the installed release", () => {
  const home = directory("home"), l = layout(home), imitations = directory("imitations"), journal = join(imitations, "journal");
  for (const name of ["systemctl", "launchctl", "docker", "id"]) command(imitations, name, `echo "${name} $*" >> '${journal}'\n${name === "id" ? "echo docker" : ""}`);
  command(imitations, "dscacheutil", `echo "dir: ${home}"`);
  const env = { PATH: `${imitations}:${bin}`, AGENT_DOCKER_SOCKET: join(imitations, "docker.sock") };
  const to = join(home, lockf ? "Library/LaunchAgents" : ".config/systemd/user"), files = readdirSync(join(repo, "integration", lockf ? "launchd" : "systemd")).sort();
  const timer = files.find(name => !name.endsWith(".service"))!, switching = lockf ? `launchctl bootstrap gui/${process.getuid!()} ${join(to, timer)}` : `systemctl --user enable --now ${timer}`;
  expect(installer(tree("1.1.0"), home, ["--revision", revision(1)], env).stdout).toBe(`installed ${revision(1)} (1.1.0)\n`);
  expect(readdirSync(to).sort()).toEqual(files);
  expect(readFileSync(journal, "utf8").split("\n")).toContain(switching);
  rmSync(join(to, timer)); rmSync(journal);
  expect(installer(l.current, home, [], env).stdout).toBe(`unchanged ${revision(1)} (1.1.0)\n`);
  expect(readdirSync(to).sort()).toEqual(files);
  expect(readFileSync(journal, "utf8").split("\n")).toContain(switching);
});

test("a timer that could not be switched on is written down next to install.json and switched on by the next run", () => {
  const home = directory("home"), l = layout(home), imitations = directory("imitations"), journal = join(imitations, "journal"), broken = join(imitations, "broken");
  const refusing = `case "$1 $2" in "bootstrap "*|"--user enable") [ ! -e '${broken}' ];; "print "*) exit 113;; esac`;
  for (const name of ["systemctl", "launchctl", "docker", "id"]) command(imitations, name, `echo "${name} $*" >> '${journal}'\n${name === "id" ? "echo docker" : name.endsWith("ctl") ? refusing : ""}`);
  command(imitations, "dscacheutil", `echo "dir: ${home}"`);
  const env = { PATH: `${imitations}:${bin}`, AGENT_DOCKER_SOCKET: join(imitations, "docker.sock") };
  const files = readdirSync(join(repo, "integration", lockf ? "launchd" : "systemd")).sort(), switching = lockf ? "launchctl bootstrap" : "systemctl --user enable --now";
  writeFileSync(broken, "");
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)], env);
  expect(p.stdout).toStartWith(`installed ${revision(1)} (1.1.0)\nwarning: "${switching} `);
  expect(p.status).toBe(0);
  expect(JSON.parse(readFileSync(l.pending, "utf8"))).toEqual(files.filter(name => lockf || name.endsWith(".timer")));
  rmSync(broken); rmSync(journal);
  expect(installer(l.current, home, [], env).stdout).toBe(`unchanged ${revision(1)} (1.1.0)\n`);
  expect(readFileSync(journal, "utf8").split("\n").filter(line => line.startsWith(switching))).toHaveLength(2);
  expect(readdirSync(l.base).sort()).toEqual(["current", "install.json", "install.lock", "releases"]);
});

test("an error while the timers are set up is a warning and does not fail the installation", () => {
  const home = directory("home"), imitations = directory("imitations");
  for (const name of ["systemctl", "launchctl", "docker", "id"]) command(imitations, name, name === "id" ? "echo docker" : "");
  command(imitations, "dscacheutil", `echo "dir: ${home}"`);
  writeFileSync(join(home, lockf ? "Library" : ".config"), "");
  const p = installer(tree("1.1.0"), home, ["--revision", revision(1)], { PATH: `${imitations}:${bin}`, AGENT_DOCKER_SOCKET: join(imitations, "docker.sock") });
  expect(p.stdout).toStartWith(`installed ${revision(1)} (1.1.0)\nwarning: cleanup timers were not set up (E`);
  expect(p.stdout).toEndWith(`; run "agent-docker gc --apply" by hand, and "bun ${home}/.local/share/agent-docker/current/scripts/install.ts" to set them up later\n`);
  expect(p.stdout.trim().split("\n")).toHaveLength(2);
  expect(p.stderr).toBe("");
  expect(p.status).toBe(0);
  expect(answer(home)).toBe(`agent-docker 1.1.0 (${revision(1)})\n`);
});
