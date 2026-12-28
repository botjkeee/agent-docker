import { mkdirSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Environment that makes the CLI and its children take the macOS code path on Linux: process.platform is replaced,
// lockf and sysctl are imitated, setsid and flock are missing, and only the Docker context knows the socket.
// ps, getsid(2) and setsid(2) stay real. It does not prove that the real macOS commands behave the same.
export function fakeMacos(dir: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = join(dir, "bin"), preload = join(dir, "preload.ts"), socket = join(dir, "docker.sock");
  mkdirSync(bin, { recursive: true });
  writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
  symlinkSync("/var/run/docker.sock", socket);
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toUpperCase();
  command(bin, "sysctl", `[ "$*" = "-n kern.bootsessionuuid" ] && echo ${boot}`);
  command(bin, "lockf", '[ "$1 $2" = "-k -t" ] || exit 64\nseconds=$3 file=$4; shift 4\nexec /usr/bin/flock --exclusive --wait "$seconds" --conflict-exit-code 75 --close "$file" "$@"');
  for (const missing of ["setsid", "flock"]) command(bin, missing, "echo command not found >&2; exit 127");
  const env = { ...base, PATH: `${bin}:${base.PATH}`, BUN_OPTIONS: `--preload=${preload}`, DOCKER_CONFIG: join(dir, "docker") };
  useContext(env, "local", `unix://${socket}`);
  return env;
}
export function useContext(env: NodeJS.ProcessEnv, name: string, host: string): void {
  for (const args of [["create", name, "--docker", `host=${host}`], ["use", name]]) {
    const p = spawnSync("docker", ["context", ...args], { env, encoding: "utf8" });
    if (p.status !== 0) throw new Error(p.stderr);
  }
}
export function command(bin: string, name: string, script: string): void { writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 }); }
