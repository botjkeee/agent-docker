---
name: docker-local-dev
description: Use when creating, changing, starting, testing, or debugging Dockerfiles, Compose environments, local databases, caches, queues, or other containerized development dependencies, especially on a shared host with parallel feature tasks.
---

# Docker Local Development

Reproduce the project's real environment and isolate each worktree. On hosts with `agent-docker` installed, temporary test environments are managed by `agent-docker`, on Linux and macOS alike. Every consumer registers before use. The last release stops services; the saved environment remains reusable for up to 72 idle hours.

## Prepare

1. Inspect production manifests, CI, existing Compose/Dockerfiles, migrations, extensions and runtime constraints. Match production-compatible versions; upgrades are separate work.
2. For a new unconstrained service, verify stable releases and supported image tags from the official source. Exclude previews and pin a meaningful tag, never `latest`.
3. Inspect `agent-docker status`, `docker compose ls`, `docker ps` with labels/ports, and `ss -ltn` (macOS: `lsof -nP -iTCP -sTCP:LISTEN`) before choosing an environment or port. Unknown existing resources are protected.
4. Keep Compose resource names scoped to its project. Remove `container_name`; do not assign global names to nonexternal networks or volumes. Keep databases and application code separate between worktrees unless sharing is intentional; a separate database on a shared server counts as separate.
5. Add healthchecks and make dependents wait for readiness. Validate Compose with `docker compose config --quiet`.

## Finite tests with agent-docker

Run startup, migrations, tests and their cleanup through one finite command:

```bash
agent-docker run -f compose.yaml --disposable-volumes -- bash -lc './scripts/test-local.sh'
```

The omitted environment name is derived from the real worktree path. `run` registers a distinct consumer, waits for Compose readiness, then releases in `finally`, including failed tests and interrupts. The last release stops containers immediately to free RAM, retaining containers/data/latest working build for 72 idle hours. Repeated GC does not extend the deadline; a new use starts a fresh idle period after its last release. Omit `--disposable-volumes` for data that must survive expiry. The initial volume policy is inherited on reuse/rebuild; never mark shared or production data disposable.

Pass dependency addresses through the test command's environment. Omit `ports` for service-to-service traffic; for host access use loopback and a dynamically allocated port:

```yaml
services:
  db:
    image: postgres:<verified-version>
    ports: ["127.0.0.1::5432"]
```

Inside the wrapped command, discover the address with `agent-docker port "$AGENT_DOCKER_ENV" db 5432`. If a fixed port is required, check it is free and choose another loopback port on collision. Leave the current owner running.

The wrapped command must wait for its children. Do not daemonize unregistered background work from `run`.

## Shared Postgres, one database per run

- When worktrees of one project need the same Postgres version and settings, share one server. Keep it in its own Compose file without `build` or bind mounts. Every task runs the same command: `agent-docker run <project>-db -f compose.db.yaml --disposable-volumes -- ./scripts/test-local.sh`.
- Each run creates its own database `<project>_test_<date>_<random>`, migrates it, gives tests only that URL, and drops it at the end, even after a failure. Never migrate, truncate or test in another run's database.
- If the project's tests cannot do this yet, keep a separate container per worktree.
- Set `max_connections` for the expected number of parallel runs (default is 100) and keep pools small.
- A killed run leaves its database behind. Drop only databases with this prefix that are over a day old and have no connections.
- Use a separate server if the version or configuration differs, or if tests change roles or server settings. Never share between projects.

## Intentional sharing and manual previews

- To share or resume a frozen stack, every branch registers separately: `agent-docker run shared-db --reuse -- ./tests`. Start the first consumer with `-f compose.yaml`. `--reuse` takes no `-f`, never rebuilds, and starts saved stopped containers in dependency/readiness order. One consumer finishing leaves the others protected.
- Application builds and bind mounts from different worktrees need separate environments by default. Active configuration changes/rebuilds are rejected; explicitly reusing accepts the existing frozen version.
- With no consumers, `run ENV -f compose.yaml -- ...` may rebuild/change the application. Unchanged database containers and volumes are preserved. Only after the new version passes readiness are superseded unreferenced owned images removed; another branch's stopped/running container still protects its image. Do not keep every old build for three days.
- Failed builds preserve the previous working image. An unchanged stack remains reusable; if replacement already changed containers, `status` reports `needsRepair` and retained `runtime.acceptedImages`. Fix the configuration and run with `-f`; do not pretend the failed stack is healthy or force image deletion.
- To leave a preview for a person, use `agent-docker hold preview-a -f compose.yaml --reason 'Manual review by user'`. Save the returned lease and report the environment, reason and access address. Release only that lease with `agent-docker release preview-a --lease TOKEN` when review is finished. Hold is persistent and does not expire automatically.
- Never run `docker compose down`, `stop`, `rm` or a global prune against a managed environment. The utility performs ownership checks and the final-consumer decision under one lock.

## Failure and cleanup

Use service logs/health, real migrations and connection tests to diagnose failures. `agent-docker status ENV --json` shows consumers; `agent-docker gc` previews abandoned runs and `agent-docker gc --apply` collects provably orphaned ones. A killed controller with a living child stays protected. Do not infer abandonment from age or a missing controller PID. On macOS the utility uses the current Docker context and accepts only a local unix socket. A sandbox that blocks or hides `ps` makes `run` and `gc` refuse; run them outside it. Unknown/corrupt state or a foreign network user requires investigation, not forced deletion.

At most 30 saved environments are kept: the next full sweep removes the longest idle ones over the limit, never active, held or persistent-volume environments. `agent-docker gc` lists what will be removed and when. On `Docker has no free addresses for a new network`, follow the printed advice and never prune.

After 72 idle hours, the utility removes exact owned containers/networks, confirmed temporary volumes and unreferenced owned build images on the next 15-minute sweep. `status` shows `idleSince`/`expiresAt`. Persistent/external volumes and bind contents remain. Daily cache GC separately has a soft 20 GB budget and never runs global container/image/volume prune. See the agent-docker README for commands, state/log locations and recovery limits.

For permanent services or hosts without this utility, use their existing management workflow with an explicit unique Compose `-p`. Remove only resources owned by the current task and only known disposable volumes; do not apply an automatic agent Stop hook. Report any resources deliberately left running.
