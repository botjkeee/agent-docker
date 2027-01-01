import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { versionLine } from "../src/version.ts";

const root = mkdtempSync(join(tmpdir(), "agent-docker-version-"));
const cli = resolve(import.meta.dir, "../src/cli.ts"), revision = "0123456789abcdef".repeat(3).slice(0, 40);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function tree(name: string, recorded?: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  if (recorded !== undefined) writeFileSync(join(dir, ".revision"), recorded);
  return dir;
}

test("an installed release names its number and revision", () => {
  expect(versionLine(tree("release", revision + "\n"))).toBe(`agent-docker 1.2.3 (${revision})`);
});

test.each([["missing", undefined], ["garbage", "main\n"], ["short", revision.slice(1)], ["uppercase", revision.toUpperCase()]])("a %s revision is reported as unknown", (name, recorded) => {
  expect(versionLine(tree(name, recorded))).toBe("agent-docker 1.2.3 (unknown)");
});

test.each(["--version", "version"])("%s answers without Docker", argument => {
  const empty = join(root, `bin-${argument}`);
  mkdirSync(empty);
  const p = spawnSync(process.execPath, [cli, argument], { env: { PATH: empty }, encoding: "utf8" });
  expect(p.stderr).toBe("");
  expect(p.stdout).toMatch(/^agent-docker \d+\.\d+\.\d+ \((?:[0-9a-f]{40}|unknown)\)\n$/);
  expect(p.status).toBe(0);
});

test("help lists --version", () => {
  const p = spawnSync(process.execPath, [cli, "help"], { encoding: "utf8" });
  expect(p.stdout).toContain("agent-docker --version");
});
