import { expect, test } from "bun:test";
import { retentionMs, savedLimit, type Manifest } from "../src/model.ts";
import { overLimit, preview } from "../src/retention.ts";

const now = Date.parse("2026-12-28T12:00:00.000Z");
function saved(name: string, idleMinutes: number, change: Partial<Manifest> = {}): Manifest {
  return { version: 2, name, project: `ad-${name}`, installation: "i", daemon: "d", created: new Date(0).toISOString(), phase: "idle", hash: "0".repeat(64), mutable: false, disposable: true, leases: [], idleSince: new Date(now - idleMinutes * 60_000).toISOString(), ...change };
}
// Newest first, so correct results cannot come from the input order.
function fill(count: number): Manifest[] { return Array.from({ length: count }, (_, i) => saved(`env-${i + 1}`, i + 1)); }

test("exactly the limit of saved environments is kept", () => {
  expect(savedLimit).toBe(30);
  expect(overLimit(fill(savedLimit), now)).toEqual([]);
});

test("the longest idle environments over the limit are selected", () => {
  expect(overLimit(fill(savedLimit + 2), now)).toEqual(["env-32", "env-31"]);
});

test("persistent, active and held environments neither count towards the limit nor get selected", () => {
  const untouchable = [
    saved("persistent", 1000, { disposable: false }),
    saved("active", 0, { phase: "ready", idleSince: undefined }),
    saved("stopping", 0, { phase: "stopping", idleSince: undefined }),
  ];
  expect(overLimit([...fill(savedLimit), ...untouchable], now)).toEqual([]);
  expect(overLimit([...fill(savedLimit + 1), ...untouchable], now)).toEqual(["env-31"]);
});

test("an already expired environment does not push out a fresh one", () => {
  const expired = saved("expired", retentionMs / 60_000);
  expect(overLimit([...fill(savedLimit), expired], now)).toEqual([]);
});

test("preview lists removals in the order they happen and says why", () => {
  const at = "2026-12-29T10:00:00.000Z", later = "2026-12-30T10:00:00.000Z";
  const lines = preview([
    { environment: "used", action: "retain-active" },
    { environment: "later", action: "retain", expiresAt: later },
    { environment: "kept-data", action: "retain", expiresAt: at, volumesKept: true },
    { environment: "locked", busy: true },
    { environment: "crashed", action: "stop" },
    { environment: "partial", action: "remove-partial" },
    { environment: "old", action: "expire", expiresAt: at },
    { environment: "extra", action: "evict", expiresAt: later },
    { environment: "images-only", imagesRemoved: 0 },
    { environment: "broken", failed: true },
  ]).split("\n").map(line => line.split(/ {2,}/));
  const local = (iso: string) => new Date(iso).toLocaleString("sv-SE").slice(0, 16);
  expect(lines).toEqual([
    ["WHEN", "ENVIRONMENT", "WHAT"],
    ["next gc", "crashed", "stop: no live consumers"],
    ["next gc", "extra", "remove: over the limit of 30 saved environments"],
    ["next gc", "images-only", "remove: leftover images no container uses"],
    ["next gc", "old", "remove: idle for 72 h"],
    ["next gc", "partial", "remove: unfinished startup or removal"],
    [local(at), "kept-data", "remove: idle for 72 h, volumes are kept"],
    [local(later), "later", "remove: idle for 72 h"],
    ["-", "broken", "not checked: error"],
    ["-", "locked", "busy, not checked"],
    ["-", "used", "keep: in use or held"],
  ]);
});

test("preview aligns its columns", () => {
  const lines = preview([
    { environment: "a", action: "retain-active" },
    { environment: "much-longer-name", action: "stop" },
  ]).split("\n");
  expect(lines).toEqual([
    "WHEN     ENVIRONMENT       WHAT",
    "next gc  much-longer-name  stop: no live consumers",
    "-        a                 keep: in use or held",
  ]);
});

test("preview says when there is nothing to list", () => {
  expect(preview([])).toBe("No managed environments");
});
