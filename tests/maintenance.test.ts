import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withMaintenance } from "../integration/maintenance.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-docker-maintenance-"));
  const oldDir = join(dir, "v1"), nextDir = join(dir, "v2"), current = join(dir, "current");
  mkdirSync(oldDir); mkdirSync(nextDir); symlinkSync(oldDir, current);
  const oldCli = join(oldDir, "cli.ts"), alias = join(current, "cli.ts"), launcher = join(dir, "agent-docker");
  const ready = join(dir, "ready"), finish = join(dir, "finish"), manifest = join(dir, "manifest"), switched = join(dir, "switched");
  writeFileSync(oldCli, `import{writeFileSync,existsSync,readFileSync,unlinkSync}from'node:fs';if(process.argv.includes('--probe')){console.log('v1');process.exit(0)}writeFileSync(${JSON.stringify(ready)},'ready');while(!existsSync(${JSON.stringify(finish)}))await Bun.sleep(20);writeFileSync(${JSON.stringify(manifest)},'1');await Bun.sleep(30);if(readFileSync(${JSON.stringify(manifest)},'utf8')!=='1')process.exit(9);unlinkSync(${JSON.stringify(manifest)});`);
  writeFileSync(join(nextDir, "cli.ts"), "console.log('v2')");
  writeFileSync(launcher, `#!/bin/sh\nexec '${process.execPath}' '${alias}' "$@"\n`, { mode: 0o755 });
  return { dir, oldCli, alias, launcher, ready, finish, manifest, switched, nextDir, current };
}
async function until(check: () => boolean) {
  const start = Date.now();
  while (!check()) { if (Date.now() - start > 5000) throw new Error("Timed out"); await Bun.sleep(20); }
}

test.skipIf(process.platform !== "linux")("maintenance excludes new calls and drains an old acquisition before its first manifest", async () => {
  const f = fixture();
  const actor = Bun.spawn([f.launcher], { stdout: "pipe", stderr: "pipe" });
  let transition: Promise<void> | undefined;
  try {
    await until(() => existsSync(f.ready));
    expect(existsSync(f.manifest)).toBe(false); // An empty registry alone misses this actor.
    transition = withMaintenance({ launcher: f.launcher, entrypoints: [f.oldCli, f.alias], timeoutMs: 5000 }, async () => {
      writeFileSync(f.switched, "switched");
      expect(existsSync(f.manifest)).toBe(false);
      symlinkSync(f.nextDir, f.current + ".next"); renameSync(f.current + ".next", f.current);
    });
    await Bun.sleep(100);
    expect(existsSync(f.switched)).toBe(false);
    const blocked = Bun.spawnSync([f.launcher, "--probe"], { stdout: "pipe", stderr: "pipe" });
    expect(blocked.exitCode).toBe(75);
    writeFileSync(f.finish, "done");
    expect(await actor.exited).toBe(0);
    await transition;
    const next = Bun.spawnSync([f.launcher, "--probe"], { stdout: "pipe", stderr: "pipe" });
    expect(next.exitCode).toBe(0); expect(next.stdout.toString().trim()).toBe("v2");
  } finally {
    if (actor.exitCode === null) actor.kill("SIGTERM");
    await actor.exited; await transition?.catch(() => {});
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("maintenance timeout preserves the old launcher and never switches a live consumer", async () => {
  const f = fixture(), original = readFileSync(f.launcher, "utf8");
  const actor = Bun.spawn([f.launcher], { stdout: "pipe", stderr: "pipe" });
  try {
    await until(() => existsSync(f.ready));
    let error = false;
    try {
      await withMaintenance({ launcher: f.launcher, entrypoints: [f.oldCli, f.alias], timeoutMs: 150 }, async () => { writeFileSync(f.switched, "unsafe"); });
    } catch { error = true; }
    expect(error).toBe(true); expect(existsSync(f.switched)).toBe(false);
    expect(readFileSync(f.launcher, "utf8")).toBe(original);
    expect(actor.exitCode).toBeNull();
    const probe = Bun.spawnSync([f.launcher, "--probe"], { stdout: "pipe", stderr: "pipe" });
    expect(probe.exitCode).toBe(0); expect(probe.stdout.toString().trim()).toBe("v1");
  } finally {
    if (actor.exitCode === null) actor.kill("SIGTERM"); await actor.exited;
    rmSync(f.dir, { recursive: true, force: true });
  }
});
