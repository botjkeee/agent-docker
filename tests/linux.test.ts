import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

// bubblewrap creates real PID namespaces without root, like the sandboxes of coding agents do.
const supported = process.platform === "linux" && spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-pid", "true"]).status === 0;
const sandboxed = test.skipIf(!supported);
const dir = mkdtempSync(join(tmpdir(), "agent-docker-linux-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A script started by its path gives the process its file name, so /proc shows a "dockerd".
writeFileSync(join(dir, "dockerd"), "#!/bin/sh\nwhile :; do sleep 0.1; done\n", { mode: 0o755 });
writeFileSync(join(dir, "probe.ts"), `
import { sessionIdentity, alive } from ${JSON.stringify(resolve(import.meta.dir, "../src/state.ts"))};
const lease = session => ({ token: "", consumer: "", created: "", session });
const session = sessionIdentity(), earlier = process.argv[2] && JSON.parse(process.argv[2]);
console.log(JSON.stringify({ session, alive: alive(lease(session)), earlierAlive: earlier && alive(lease({ ...earlier, id: session.id, start: "1" })) }));
`);
writeFileSync(join(dir, "alive.ts"), `
import { alive } from ${JSON.stringify(resolve(import.meta.dir, "../src/state.ts"))};
console.log(alive({ token: "", consumer: "", created: "", session: JSON.parse(process.argv[2]) }));
`);

function probe(sandbox: string[], docker: boolean, ...args: string[]) {
  const daemon = docker ? `${join(dir, "dockerd")} >/dev/null 2>&1 & until grep -qx dockerd /proc/$!/comm; do :; done; ` : "";
  return spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-pid", ...sandbox, "sh", "-c", `${daemon}setsid --wait "$@"; code=$?; ${docker ? "kill $!; " : ""}exit $code`, "sh", process.execPath, join(dir, "probe.ts"), ...args], { encoding: "utf8", timeout: 30_000 });
}

sandboxed("a sandbox that does not see the Docker daemon cannot become a consumer", () => {
  const p = probe(["--proc", "/proc"], false);
  expect(p.status).toBe(1);
  expect(p.stderr).toContain("PID namespace of the Docker daemon");
});

sandboxed("a sandbox that only sees /proc of the outer namespace cannot become a consumer", () => {
  const outer = Bun.spawn([join(dir, "dockerd")]);
  try {
    const p = probe([], false);
    expect(p.status).toBe(1);
    expect(p.stderr).toContain("PID namespace of the Docker daemon");
  } finally { outer.kill(); }
});

sandboxed("a system container that runs Docker itself can have consumers", () => {
  const p = probe(["--proc", "/proc"], true);
  expect(p.status, p.stderr).toBe(0);
  expect(JSON.parse(p.stdout).alive).toBe(true);
});

sandboxed("a restarted system container does not take a reused session ID for the earlier consumer", () => {
  const before = probe(["--proc", "/proc"], true);
  expect(before.status, before.stderr).toBe(0);
  const after = probe(["--proc", "/proc"], true, JSON.stringify(JSON.parse(before.stdout).session));
  expect(after.status, after.stderr).toBe(0);
  expect(JSON.parse(after.stdout).earlierAlive).toBe(false);
});

sandboxed("a sandbox that sees /proc of an ordinary host reports the host's live consumer as alive", () => {
  const consumer = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  try {
    const stat = readFileSync(`/proc/${consumer.pid}/stat`, "utf8").split(" ");
    expect(Number(stat[5])).toBe(consumer.pid!);
    const session = { id: consumer.pid, start: stat[21], boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
    const p = spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-pid", process.execPath, join(dir, "alive.ts"), JSON.stringify(session)], { encoding: "utf8", timeout: 30_000 });
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout.trim()).toBe("true");
  } finally { consumer.kill(); }
});
