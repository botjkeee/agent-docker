import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, type Registry } from "../src/state.ts";
import type { Manifest } from "../src/model.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-docker-state-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const r: Registry = { base: dir, dir, installation: "00000000-0000-4000-8000-000000000000", daemon: "daemon" };
const saved: Manifest = { version: 2, name: "feature", project: "ad-feature", installation: r.installation, daemon: r.daemon, created: new Date(0).toISOString(), phase: "idle", hash: "0".repeat(64), mutable: false, disposable: true, leases: [], idleSince: new Date(0).toISOString() };

test("state of the current format is read", () => {
  writeFileSync(join(dir, "feature.json"), JSON.stringify(saved));
  expect(load(r, "feature")).toEqual(saved);
});

// An update may change the format while an older process still runs: it must refuse, not rewrite what it cannot read.
test("state of a later format is refused", () => {
  writeFileSync(join(dir, "feature.json"), JSON.stringify({ ...saved, version: 3 }));
  expect(() => load(r, "feature")).toThrow("Invalid state for feature; refusing Docker changes");
});
