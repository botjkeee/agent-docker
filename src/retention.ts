import { retentionMs, savedLimit, type Manifest } from "./model.ts";

export function expiresAt(m: Manifest): string { return new Date(Date.parse(m.idleSince!) + retentionMs).toISOString(); }
// Names of the longest idle environments beyond the limit. Persistent environments never count, their containers
// wait for the ordinary expiry.
export function overLimit(manifests: Manifest[], now: number): string[] {
  const saved = manifests
    .filter(m => m.phase === "idle" && m.disposable && Date.parse(expiresAt(m)) > now)
    .sort((a, b) => Date.parse(a.idleSince!) - Date.parse(b.idleSince!));
  return saved.slice(0, Math.max(0, saved.length - savedLimit)).map(m => m.name);
}

export type Finding = { environment: string; action?: string; expiresAt?: string; volumesKept?: boolean; busy?: boolean; failed?: boolean };
export function preview(findings: Finding[]): string {
  const rows = findings.map(describe).sort((a, b) => a.order - b.order || a.environment.localeCompare(b.environment));
  if (!rows.length) return "No managed environments";
  const table = [["WHEN", "ENVIRONMENT", "WHAT"], ...rows.map(r => [r.when, r.environment, r.what])];
  const widths = [0, 1].map(column => Math.max(...table.map(row => row[column].length)));
  return table.map(row => `${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2]}`).join("\n");
}
function describe(f: Finding): { order: number; when: string; environment: string; what: string } {
  const { environment } = f;
  if (f.failed) return { order: Infinity, when: "-", environment, what: "not checked: error" };
  if (f.busy) return { order: Infinity, when: "-", environment, what: "busy, not checked" };
  const idle = `remove: idle for ${retentionMs / 3600_000} h${f.volumesKept ? ", volumes are kept" : ""}`;
  if (f.action === "retain") return { order: Date.parse(f.expiresAt!), when: new Date(f.expiresAt!).toLocaleString("sv-SE").slice(0, 16), environment, what: idle };
  if (f.action === "retain-active") return { order: Infinity, when: "-", environment, what: "keep: in use or held" };
  const due: Record<string, string> = {
    expire: idle,
    evict: `remove: over the limit of ${savedLimit} saved environments`,
    stop: "stop: no live consumers",
    "remove-partial": "remove: unfinished startup or removal",
  };
  return { order: 0, when: "next gc", environment, what: f.action ? due[f.action] : "remove: leftover images no container uses" };
}
