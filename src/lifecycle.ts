import { randomUUID } from "node:crypto";
import { load, save, forget, manifests, alive, dockerPidNamespace, type Registry } from "./state.ts";
import { configuration, checkProject, checkResourceNames, cleanup, cleanupImages, projectContainers, start, stop, resume, inventory, port } from "./docker.ts";
import { expiresAt, overLimit } from "./retention.ts";
import { type Options, type Lease, type Manifest } from "./model.ts";

export type Transaction = { action: "acquire" | "release" | "status" | "gc" | "port"; options: Options; lease?: Lease; service?: string; number?: string; limit?: boolean };
export async function transaction(r: Registry, t: Transaction): Promise<unknown> {
  const o = t.options;
  let m = load(r, o.name);
  if (t.action === "acquire") {
    if (o.reuse && o.files.length) throw new Error("--reuse accepts the existing frozen environment, without -f");
    if (m && !["ready", "idle"].includes(m.phase)) throw new Error("Environment needs recovery; run agent-docker gc --apply first");
    if (m?.phase === "ready" && !m.leases.length) throw new Error("Environment needs GC before acquisition");
    const resolved = o.reuse ? undefined : await configuration(o);
    if (m?.leases.length) {
      if (resolved && (resolved.hash !== m.hash || m.mutable)) throw new Error("Active environment is frozen; use a separate environment or explicitly --reuse without -f");
      await checkProject(r, m.name);
      const current = await projectContainers(m.project);
      if (!current.length || current.some(c => !c.State.Running && !(m!.runtime?.completed.includes(c.Config.Labels["com.docker.compose.service"]) && c.State.ExitCode === 0))) throw new Error("An existing service is stopped; refusing to recreate a live environment");
      m.leases.push(t.lease!);
      save(r, m);
    } else {
      if (!m) {
        if (!resolved) throw new Error("No saved environment to reuse");
        await checkProject(r, o.name);
        if ((await projectContainers(`ad-${o.name}`)).length) throw new Error("Managed containers exist without their registry; refusing adoption or recreation");
        await checkResourceNames(r, o.name, resolved.config);
        m = { version: 2, name: o.name, project: `ad-${o.name}`, installation: r.installation, daemon: r.daemon, created: new Date().toISOString(), phase: "starting", hash: resolved.hash, mutable: resolved.mutable, disposable: o.disposable, leases: [] };
      } else {
        if (o.disposable && !m.disposable) throw new Error("Existing environment has a persistent volume policy; use a new environment to change it");
        if (o.reuse && (!m.runtime || m.needsRepair)) throw new Error("Saved environment needs repair; provide -f compose.yaml");
        await stop(r, m);
        if (resolved) await checkResourceNames(r, o.name, resolved.config);
      }
      const previous = m.runtime;
      const canResume = !!m.runtime && !m.needsRepair && (!resolved || (resolved.hash === m.hash && !m.mutable));
      m.phase = "starting"; m.leases = [t.lease!]; delete m.idleSince;
      save(r, m);
      try {
        if (canResume) await resume(r, m);
        else await start(r, m, resolved!, m.disposable);
        if (resolved) {
          m.runtime = await inventory(r, m, resolved.config);
          m.hash = resolved.hash; m.mutable = resolved.mutable;
        }
        m.phase = "ready"; delete m.needsRepair;
        save(r, m);
      } catch (error) {
        m.leases = [];
        if (previous) {
          m.runtime = previous; m.needsRepair = true; m.phase = "stopping"; save(r, m);
          try {
            const current = await projectContainers(m.project);
            if (current.length === previous.containers.length && previous.containers.every(saved => current.some(c => c.Id === saved.id && c.Config.Labels["com.docker.compose.service"] === saved.service && previous.acceptedImages.includes(c.Image)))) m.needsRepair = false;
            await becomeIdle(r, m);
          } catch (stopError) { console.error(`Failed replacement retained for recovery: ${stopError}`); }
        } else {
          m.phase = "cleanup"; save(r, m);
          try { await cleanup(r, m); forget(r, m.name); } catch (cleanupError) { console.error(`Partial startup preserved for GC: ${cleanupError}`); }
        }
        throw error;
      }
      try { await cleanupImages(r, m.name, m.runtime?.acceptedImages); }
      catch (error) { console.error(`Superseded image cleanup deferred to GC: ${error}`); }
    }
    return { environment: o.name, lease: t.lease!.token };
  }
  if (t.action === "status") return m ? { ...m, ...(m.idleSince ? { expiresAt: expiresAt(m) } : {}), leases: m.leases.map(l => ({ ...l, alive: alive(l) })) } : null;
  if (!m) {
    if (t.action === "gc") return { environment: o.name, imagesRemoved: o.apply ? await cleanupImages(r, o.name) : 0 };
    throw new Error(`No managed environment ${o.name}`);
  }
  if (t.action === "port") return port(r, m, t.service!, t.number!);
  if (t.action === "gc" && m.phase === "idle") {
    const expired = Date.now() >= Date.parse(expiresAt(m));
    // Counted here, right before removal: other environments may have been resumed or removed since the sweep began.
    const evicted = !!t.limit && overLimit(manifests(r), Date.now()).includes(m.name);
    if (!o.apply) return { environment: m.name, action: expired ? "expire" : evicted ? "evict" : "retain", expiresAt: expiresAt(m), volumesKept: !m.disposable };
    if (expired || evicted) return remove(r, m);
    await stop(r, m);
    await cleanupImages(r, m.name, m.runtime?.acceptedImages);
    return { environment: m.name, retained: true, expiresAt: expiresAt(m) };
  }
  if (t.action === "release") {
    if (!m.leases.some(l => l.token === o.lease)) throw new Error("Unknown lease; no consumers were released");
    m.leases = m.leases.filter(l => l.token !== o.lease);
  } else {
    if (!dockerPidNamespace()) throw new Error("gc must run in the PID namespace of the Docker daemon to verify consumers");
    const orphaned = m.leases.filter(l => !alive(l));
    if (!o.apply) return { environment: m.name, orphaned: orphaned.map(l => l.token), action: m.leases.length === orphaned.length ? (m.phase === "cleanup" ? "remove-partial" : "stop") : "retain-active" };
    m.leases = m.leases.filter(l => alive(l));
  }
  if (m.leases.length) {
    save(r, m);
    if (t.action === "gc" && m.phase === "ready") await cleanupImages(r, m.name, m.runtime?.acceptedImages);
    return { environment: m.name, remaining: m.leases.length };
  }
  if (m.phase === "cleanup") return remove(r, m);
  await becomeIdle(r, m);
  return { environment: m.name, stopped: true, expiresAt: expiresAt(m) };
}
async function becomeIdle(r: Registry, m: Manifest): Promise<void> {
  m.phase = "stopping"; save(r, m);
  await stop(r, m);
  m.phase = "idle"; m.idleSince = new Date().toISOString(); save(r, m);
}
async function remove(r: Registry, m: Manifest): Promise<unknown> {
  // A blocked removal must leave a saved environment reusable.
  await cleanup(r, m, () => { m.phase = "cleanup"; save(r, m); });
  forget(r, m.name);
  return { environment: m.name, removed: true };
}
export function lease(consumer: string, reason?: string, session?: Lease["session"]): Lease {
  return { token: randomUUID(), consumer, created: new Date().toISOString(), ...(reason ? { reason } : { session }) };
}
