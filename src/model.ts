export const label = "dev.datalouna.agent-docker";
export const retentionMs = 72 * 3600_000;
export const savedLimit = 30;
export type Lease = { token: string; consumer: string; reason?: string; created: string; session?: { id: number; start: string; boot: string } };
export type Runtime = { containers: { id: string; service: string }[]; order: string[]; completed: string[]; acceptedImages: string[] };
export type Manifest = { version: 2; name: string; project: string; installation: string; daemon: string; created: string; phase: "starting" | "ready" | "stopping" | "idle" | "cleanup"; hash: string; mutable: boolean; disposable: boolean; leases: Lease[]; runtime?: Runtime; idleSince?: string; needsRepair?: boolean };
export type Options = { name: string; files: string[]; consumer: string; reuse: boolean; disposable: boolean; reason?: string; lease?: string; command: string[]; apply: boolean; json: boolean };

export function environmentName(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) throw new Error("Environment must be 1–48 lowercase letters, digits or hyphens");
  return value;
}
