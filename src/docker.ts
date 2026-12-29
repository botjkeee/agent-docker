import { dirname, resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { label, type Manifest, type Options, type Runtime } from "./model.ts";
import { hash, atomic, type Registry } from "./state.ts";
import { dockerEndpoint } from "./macos.ts";

let selected: string | undefined;
// Only a local socket: on Linux always the system one, on macOS that of the current Docker context. Everything
// started by a command, its transactions and nested calls, keeps its endpoint even if the user switches the context.
export function endpoint(): string {
  if (process.platform !== "darwin") return "unix:///var/run/docker.sock";
  selected ??= process.env.AGENT_DOCKER_ENDPOINT || dockerEndpoint();
  if (!/^unix:\/\/\/./.test(selected)) throw new Error(`Docker endpoint ${selected} is not a local unix socket; select a local context with docker context use`);
  return selected;
}

export function dockerEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, DOCKER_HOST: endpoint() };
  for (const key of ["DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "BUILDX_BUILDER"]) delete env[key];
  env.BUILDX_BUILDER = "default";
  return env;
}
export async function docker(args: string[], input?: string): Promise<string> {
  const { out, err, code } = await dockerResult(args, input);
  if (code !== 0) throw failure(args, code, err);
  return out.trim();
}
async function dockerResult(args: string[], input?: string) {
  const p = Bun.spawn(["docker", "--host", endpoint(), ...args], { env: dockerEnvironment(), stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
function failure(args: string[], code: number, err: string): Error {
  const message = `Docker ${args[0]} failed (${code}): ${err.slice(-4000)}`;
  // Docker 29 wording, then the wording of earlier releases.
  if (!/all predefined address pools have been fully subnetted|could not find an available, non-overlapping IPv4 address pool/.test(err)) return new Error(message);
  return new Error(`Docker has no free addresses for a new network: every existing network, including those of saved stopped environments, holds a range.
"agent-docker gc" shows what will be removed and when; "agent-docker gc --apply" removes only what is already due. To keep working now, join a suitable saved environment with --reuse.
If this repeats, ask the host administrator to add smaller ranges through default-address-pools in ${process.platform === "darwin" ? "the Docker Engine settings of OrbStack or Docker Desktop" : "/etc/docker/daemon.json"}. Do not run docker network prune or docker system prune: they delete networks saved by other tasks.
${message}`);
}
export function ownership(r: Registry, name: string): Record<string, string> {
  return { [`${label}.managed`]: "true", [`${label}.installation`]: r.installation, [`${label}.environment`]: name };
}
export function owned(labels: any, r: Registry, name: string, kind: string): boolean {
  return labels?.[`${label}.kind`] === kind && Object.entries(ownership(r, name)).every(([key, value]) => labels?.[key] === value);
}
function filters(r: Registry, name: string): string[] { return Object.entries(ownership(r, name)).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]); }
function ids(text: string): string[] { return text.split("\n").filter(Boolean); }
export async function inspect(kind: string, identifiers: string[], allowDisappeared = false): Promise<any[]> {
  if (!identifiers.length) return [];
  const args = [kind, "inspect", ...identifiers];
  if (!allowDisappeared) return JSON.parse(await docker(args));
  const { out, err, code } = await dockerResult(args);
  if (code === 0) return JSON.parse(out);
  if (code !== 1) throw failure(args, code, err);
  // Docker returns the successfully inspected objects plus exact NotFound errors
  // when another task removes a snapshot member. Never ignore other failures.
  const messages = err.trim().split("\n").map(line => /^Error(?: response from daemon)?: No such (container|image|object): (\S+)$/.exec(line.trim()));
  if (messages.some(m => !m || (m[1] !== kind && m[1] !== "object"))) throw failure(args, code, err);
  let found: any[];
  try { found = JSON.parse(out); } catch { throw failure(args, code, err); }
  if (!Array.isArray(found)) throw failure(args, code, err);
  const missing = identifiers.filter(id => !found.some(object => sameId(id, object.Id)));
  if (!missing.length || messages.length !== missing.length || !missing.every(id => messages.some(m => sameId(id, m![2])))) throw failure(args, code, err);
  return found;
}
function sameId(a: string, b: string): boolean {
  if (typeof b !== "string") return false;
  const left = a.replace(/^sha256:/, ""), right = b.replace(/^sha256:/, "");
  return left.startsWith(right) || right.startsWith(left);
}
export async function projectContainers(project: string): Promise<any[]> {
  return inspect("container", ids(await docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`])));
}
export async function checkProject(r: Registry, name: string): Promise<void> {
  const project = `ad-${name}`;
  const containers = await projectContainers(project);
  if (containers.some(c => !owned(c.Config.Labels, r, name, "container"))) throw new Error(`Unmanaged containers conflict with project ${project}`);
  for (const kind of ["network", "volume"]) {
    const resources = await inspect(kind, ids(await docker([kind, "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`])));
    if (resources.some(v => !owned(v.Labels, r, name, kind))) throw new Error(`Unmanaged ${kind} conflicts with project ${project}`);
  }
}
export async function checkResourceNames(r: Registry, name: string, config: any): Promise<void> {
  for (const [section, kind] of [["networks", "network"], ["volumes", "volume"]]) {
    const existing = new Set(ids(await docker([kind, "ls", "--format", "{{.Name}}"]))) ;
    for (const resource of Object.values<any>(config[section] || {})) {
      if (!resource.external && existing.has(resource.name)) {
        const [current] = await inspect(kind, [resource.name]);
        if (!owned(current.Labels, r, name, kind)) throw new Error(`Unmanaged ${kind} already uses name ${resource.name}; refusing adoption`);
      }
    }
  }
}
export async function configuration(o: Options) {
  if (!o.files.length) throw new Error("A new environment requires -f compose.yaml (or use --reuse for an active environment)");
  const files = o.files.map(f => resolve(f));
  const directory = dirname(files[0]);
  const config = JSON.parse(await docker(["compose", "--project-directory", directory, "-p", `ad-${o.name}`, ...files.flatMap(f => ["-f", f]), "config", "--format", "json"]));
  for (const service of Object.values<any>(config.services || {})) {
    if (service.container_name) throw new Error("container_name is unsafe on a shared host; remove it");
  }
  for (const kind of ["networks", "volumes"]) for (const resource of Object.values<any>(config[kind] || {})) {
    if (!resource.external && !resource.name?.startsWith(`ad-${o.name}_`)) throw new Error(`Nonexternal ${kind} must use the Compose project prefix`);
  }
  const mutable = Object.values<any>(config.services || {}).some(s => s.build || s.volumes?.some((v: any) => v.type === "bind") || s.develop);
  return { config, directory, hash: hash(JSON.stringify(config)), mutable };
}
export async function start(r: Registry, m: Manifest, resolved: Awaited<ReturnType<typeof configuration>>, disposable: boolean): Promise<void> {
  const config = resolved.config;
  const labels = ownership(r, m.name);
  for (const [serviceName, service] of Object.entries<any>(config.services)) {
    service.labels = { ...service.labels, ...labels, [`${label}.kind`]: "container", [`${label}.volume-policy`]: disposable ? "disposable" : "persistent" };
    if (service.build) {
      service.image = `agent-docker/${r.installation.slice(0, 12)}/${m.name}-${serviceName}:${randomUUID()}`;
      service.build.labels = { ...service.build.labels, ...labels, [`${label}.kind`]: "image" };
      delete service.build.tags;
    }
  }
  for (const kind of ["networks", "volumes"]) for (const resource of Object.values<any>(config[kind] || {})) {
    if (!resource.external) resource.labels = { ...resource.labels, ...labels, [`${label}.kind`]: kind === "volumes" ? "volume" : "network", ...(kind === "volumes" ? { [`${label}.volume-policy`]: disposable ? "disposable" : "persistent" } : {}) };
  }
  await docker(["compose", "--project-directory", resolved.directory, "-p", m.project, "-f", "-", "up", "-d", "--wait", "--wait-timeout", "120", ...(resolved.mutable ? ["--build"] : [])], JSON.stringify(config));
}
async function safeResources(r: Registry, m: Manifest) {
  await checkProject(r, m.name);
  const containers = await projectContainers(m.project);
  const networks = await inspect("network", ids(await docker(["network", "ls", "-q", ...filters(r, m.name)])));
  const volumes = await inspect("volume", ids(await docker(["volume", "ls", "-q", ...filters(r, m.name)])));
  const containerIds = new Set(containers.map(c => c.Id));
  for (const network of networks) if (Object.keys(network.Containers || {}).some(id => !containerIds.has(id))) throw new Error(`Foreign consumer on network ${network.Name}; environment preserved`);
  const all = await inspect("container", ids(await docker(["ps", "-aq"])), true);
  const disposable = new Set(volumes.filter(v => v.Labels?.[`${label}.volume-policy`] === "disposable").map(v => v.Name));
  for (const foreign of all.filter(c => !containerIds.has(c.Id))) {
    if (networks.some(n => Object.entries<any>(foreign.NetworkSettings?.Networks || {}).some(([name, endpoint]) => name === n.Name || endpoint.NetworkID === n.Id))) throw new Error(`Foreign container references a managed network; environment preserved`);
  }
  if (all.some(c => !containerIds.has(c.Id) && c.Mounts?.some((v: any) => disposable.has(v.Name)))) throw new Error("Foreign consumer uses a disposable volume; environment preserved");
  return { containers, networks, volumes, disposable };
}
export async function stop(r: Registry, m: Manifest): Promise<void> {
  const { containers } = await safeResources(r, m);
  try { await preserveLogs(r, m.name, containers); }
  catch (error) { console.error(`Diagnostic snapshot unavailable for ${m.name}: ${error}`); }
  for (const c of containers) if (c.State.Running) await docker(["stop", "--time", "15", c.Id]);
}
export async function cleanup(r: Registry, m: Manifest, verified: () => void = () => {}): Promise<void> {
  const { containers, networks, volumes, disposable } = await safeResources(r, m);
  verified();
  try { await preserveLogs(r, m.name, containers); }
  catch (error) { console.error(`Diagnostic snapshot unavailable for ${m.name}: ${error}`); }
  for (const c of containers) {
    if (c.State.Running) await docker(["stop", "--time", "15", c.Id]);
    await docker(["rm", ...(c.Config.Labels?.[`${label}.volume-policy`] === "disposable" ? ["--volumes"] : []), c.Id]);
  }
  for (const network of networks) await docker(["network", "rm", network.Id]);
  for (const volume of volumes) if (disposable.has(volume.Name)) await docker(["volume", "rm", volume.Name]);
  await cleanupImages(r, m.name);
}

export async function inventory(r: Registry, m: Manifest, config: any): Promise<Runtime> {
  await checkProject(r, m.name);
  const order: string[] = [], visiting = new Set<string>(), completed = new Set<string>();
  function visit(service: string): void {
    if (order.includes(service)) return;
    if (visiting.has(service) || !config.services[service]) throw new Error("Invalid runtime dependency graph");
    visiting.add(service);
    for (const [dependency, settings] of Object.entries<any>(config.services[service].depends_on || {})) {
      if (settings.condition === "service_completed_successfully") completed.add(dependency);
      visit(dependency);
    }
    visiting.delete(service); order.push(service);
  }
  for (const name of Object.keys(config.services)) visit(name);
  const containers = await projectContainers(m.project);
  // Removed services are obsolete only after the replacement passed readiness.
  for (const c of containers) if (!order.includes(c.Config.Labels["com.docker.compose.service"])) {
    if (c.State.Running) throw new Error("An obsolete service is unexpectedly running; refusing removal");
    await docker(["rm", c.Id]);
  }
  const current = containers.filter(c => order.includes(c.Config.Labels["com.docker.compose.service"]));
  if (!current.length) throw new Error("No service containers in the accepted environment");
  return { containers: current.map(c => ({ id: c.Id, service: c.Config.Labels["com.docker.compose.service"] })), order, completed: [...completed], acceptedImages: [...new Set(current.map(c => c.Image))] };
}
export async function resume(r: Registry, m: Manifest): Promise<void> {
  if (!m.runtime || m.needsRepair) throw new Error("Saved runtime needs repair; provide -f compose.yaml");
  const { containers } = await safeResources(r, m);
  const current = new Map(containers.map(c => [c.Id, c]));
  if (m.runtime.containers.some(c => !current.has(c.id))) throw new Error("Saved service container is missing; provide -f compose.yaml to repair");
  for (const service of m.runtime.order) {
    const members = m.runtime.containers.filter(c => c.service === service);
    for (const c of members) if (!current.get(c.id).State.Running) await docker(["start", c.id]);
    const deadline = Date.now() + 120_000;
    for (const member of members) {
      while (true) {
        const [c] = await inspect("container", [member.id]);
        if (m.runtime.completed.includes(service) && c.State.Status === "exited" && c.State.ExitCode === 0) break;
        if (c.State.Running && !m.runtime.completed.includes(service) && (!c.State.Health || c.State.Health.Status === "healthy")) break;
        if (!c.State.Running || c.State.Health?.Status === "unhealthy" || Date.now() >= deadline) throw new Error(`Service ${service} failed readiness during resume`);
        await Bun.sleep(200);
      }
    }
  }
}

async function streamTail(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  let tail = Buffer.alloc(0);
  for await (const chunk of stream) tail = Buffer.concat([tail, Buffer.from(chunk)]).subarray(-limit);
  return tail.toString("utf8");
}
async function preserveLogs(r: Registry, name: string, containers: any[]): Promise<void> {
  if (!containers.length) return;
  const entries = [];
  let remaining = 64 * 1024;
  for (const c of containers) {
    if (!remaining) break;
    const p = Bun.spawn(["docker", "--host", endpoint(), "logs", "--tail", "80", c.Id], { env: dockerEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timeout = setTimeout(() => p.kill("SIGKILL"), 10_000);
    try {
      const [out, err, code] = await Promise.all([streamTail(p.stdout, 16 * 1024), streamTail(p.stderr, 16 * 1024), p.exited]);
      if (code !== 0) {
        const unavailable = (err || `docker logs exited ${code}`).slice(-Math.min(remaining, 2048));
        remaining -= unavailable.length;
        entries.push({ container: c.Id, service: c.Config.Labels?.["com.docker.compose.service"], unavailable });
        continue;
      }
      const tail = (out + err).slice(-Math.min(remaining, 16 * 1024));
      remaining -= tail.length;
      entries.push({ container: c.Id, service: c.Config.Labels?.["com.docker.compose.service"], tail });
    } finally { clearTimeout(timeout); }
  }
  atomic(join(r.dir, name + ".log"), { environment: name, saved: new Date().toISOString(), entries });
  const snapshots = readdirSync(r.dir).filter(f => f.endsWith(".log")).map(file => ({ file, time: statSync(join(r.dir, file)).mtimeMs })).sort((a, b) => b.time - a.time);
  for (const snapshot of snapshots.slice(20)) {
    try { unlinkSync(join(r.dir, snapshot.file)); } catch (error: any) { if (error.code !== "ENOENT") throw error; }
  }
}
export async function port(r: Registry, m: Manifest, service: string, number: string): Promise<string> {
  const containers = (await projectContainers(m.project)).filter(c => owned(c.Config.Labels, r, m.name, "container") && c.Config.Labels["com.docker.compose.service"] === service);
  if (containers.length !== 1) throw new Error("Expected one managed service container");
  const bindings = containers[0].NetworkSettings.Ports[`${number}/tcp`];
  if (!bindings?.length) throw new Error("Service has no published TCP port");
  if (!bindings[0].HostIp || bindings[0].HostIp === "0.0.0.0" || bindings[0].HostIp === "::") throw new Error("Published port must bind to loopback");
  return `${bindings[0].HostIp}:${bindings[0].HostPort}`;
}

async function managedImages(r: Registry, name?: string): Promise<any[]> {
  const selected = name ? filters(r, name) : ["--filter", `label=${label}.managed=true`, "--filter", `label=${label}.installation=${r.installation}`];
  const imageIds = [...new Set(ids(await docker(["image", "ls", "-q", ...selected, "--filter", `label=${label}.kind=image`])))] ;
  return inspect("image", imageIds, true);
}
export async function imageEnvironments(r: Registry): Promise<string[]> {
  return [...new Set((await managedImages(r)).map(image => image.Config.Labels[`${label}.environment`]))];
}
export async function foreignManaged(r: Registry): Promise<string[]> {
  const found: string[] = [];
  for (const kind of ["container", "network", "volume"]) {
    const resources = await inspect(kind, ids(await docker([kind, "ls", "-q", ...(kind === "container" ? ["-a"] : []), "--filter", `label=${label}.managed=true`])), kind === "container");
    for (const resource of resources) {
      const labels = kind === "container" ? resource.Config.Labels : resource.Labels;
      if (labels?.[`${label}.installation`] !== r.installation) found.push(`${kind} ${resource.Name.replace(/^\//, "")} installation=${labels?.[`${label}.installation`]}`);
    }
  }
  return found;
}
export async function cleanupImages(r: Registry, name: string, protectedImages: string[] = []): Promise<number> {
  const images = await managedImages(r, name);
  const all = await inspect("container", ids(await docker(["ps", "-aq"])), true);
  const references = new Set([...all.map(c => c.Image), ...protectedImages]);
  const prefix = `agent-docker/${r.installation.slice(0, 12)}/${name}-`;
  let removed = 0;
  for (const image of images) {
    if (!owned(image.Config.Labels, r, name, "image") || references.has(image.Id) || image.RepoDigests?.some((digest: string) => !digest.startsWith(prefix))) continue;
    const tags: string[] = image.RepoTags || [];
    if (tags.some(tag => !tag.startsWith(prefix))) continue;
    for (const reference of tags.length ? tags : [image.Id]) await docker(["image", "rm", reference]);
    removed++;
  }
  return removed;
}
export async function cacheGc(apply: boolean): Promise<string> {
  const builder = await docker(["buildx", "inspect", "default"]);
  const context = JSON.parse(await docker(["context", "inspect", "default"]))[0];
  if (!/^Driver:\s+docker\s*$/m.test(builder) || !/^Endpoint:\s+default\s*$/m.test(builder) || context.Endpoints?.docker?.Host !== endpoint()) throw new Error("Default builder is not the verified local Docker driver; cache GC refused");
  if (!apply) return await docker(["buildx", "du", "--builder", "default"]) + "\nDry run: cache-gc --apply enforces a soft 20 GB budget";
  return docker(["buildx", "prune", "--builder", "default", "--force", "--max-used-space", "20GB"]);
}
