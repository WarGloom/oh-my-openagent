# monitor — Managed Watcher Backend

**Generated:** 2026-08-17

## OVERVIEW

Backend for the `monitor_*` tools: spawn long-running watcher processes, decode their stdout/stderr into lines, filter by regex, keep a per-monitor ring buffer, and inject batched output into the parent session as internal prompts. On an OpenCode 2.x host with daemon-backed shell commands the processes outlive a plugin reload and a planned server restart; elsewhere they are child processes of the server. **OFF by default** — gated on `monitor.enabled` (schema in [`src/config/schema/monitor.ts`](../../config/schema/monitor.ts)). Tool wrappers live in [`src/tools/monitor/`](../../tools/monitor); this directory owns the manager, pipeline, and delivery logic.

## STRUCTURE

| Module | Role |
|--------|------|
| `index.ts` | Barrel: re-exports `types` plus `MonitorManager` / `createMonitorManager` |
| `manager.ts` | `MonitorManager` — start/stop/list/get/getOutput/handleEvent/shutdown/release; restore at construction (`whenLoaded`); per-session capacity; registers with background-agent `process-cleanup` |
| `manager-internals.ts` | `DEFAULT_MONITOR_CONFIG`, injector timing constants, `InternalMonitorState`, deps/options types, scheduler + id factory |
| `monitor-state-factory.ts` | Wires process + pipeline + injector into `InternalMonitorState`; observes process exit |
| `process.ts` | `spawnMonitoredProcess` — child-process path: detached spawn via `bun-spawn-shim`, process-group kill with 5s grace, max-runtime timer |
| `durable-host.ts` | `DurableMonitorHost` contract and `StoredMonitor` record; `takeMonitorOwnership` — one owner per directory, kept on `globalThis` because a reload imports the module again |
| `durable-monitors.ts` | `DurableMonitors` — start, `takeOver`, settle and end of monitors on a durable host; ordered record writes per monitor |
| `line-stream.ts` | Chunk-to-line decoding, ANSI stripping, binary suppression, per-line byte cap |
| `filter.ts` | `createMonitorFilter` — regex validation (length cap, quantifier scan against catastrophic backtracking), ANSI-stripped matching |
| `pipeline.ts` | Reads stdout/stderr, sequences lines, routes matched/unmatched to ring + batcher; on a replay, matched lines up to `deliveredSeq` skip the batcher |
| `ring-buffer.ts` | `MonitorRingBuffer` — bounded matched/unmatched line stores plus `MonitorCounters` (drops, bytes, lastSequence) |
| `batcher.ts` | `MonitorBatcher` — flush on max lines / max bytes / interval, injectable scheduler |
| `envelope.ts` | `formatMonitorBatch` — `[OMO MONITOR OUTPUT]` envelope with `stream_policy: untrusted_observation` warning; timeout and lost-process messages |
| `output-injector.ts` | `MonitorOutputInjector` — queues batches, dispatches via `prompt-async-gate`, defers around active user turns; reports each settled delivery through `onSettled` |
| `output-injector-dispatch.ts` | `dispatchMonitorDelivery` — one dispatch for all ready monitors of a session; returns the retry delay when it was not accepted |
| `output-injector-session-inspect.ts` | Session-message inspection: accepted-message detection, user-message-in-progress, blocking assistant turns |
| `output-injector-types.ts` | Injector deps and session-message shapes |
| `permission.ts` | `monitor_start` gate: bash-equivalent permission ask when available, else fail closed to `monitor.allowed_commands` |
| `types.ts` | Public contracts: `MonitorRecord`, `MonitorManager`, counters, tool arg shapes |

## KEY EXPORTS

- `createMonitorManager(options)` / `MonitorManager` — the only stateful entry point; everything else is composed behind it.
- `types.ts` — `MonitorRecord`, `MonitorStartOpts`, `MonitorOutputQuery`, `MonitorManagerEvent` (`session.idle` / `session.deleted`).
- Defaults in `manager-internals.ts`: 3 monitors per session, 30min max runtime, 1000-line ring, 50-line/16KB/1s batches.

## HOW IT WIRES

| Where | What |
|-------|------|
| [`src/plugin/tool-registry-gated-tools.ts`](../../plugin/tool-registry-gated-tools.ts) | Registers `monitor_start` / `monitor_stop` / `monitor_list` / `monitor_output` (from `src/tools/monitor/create-monitor-tools.ts`) only when `monitor.enabled` and a manager exists |
| [`src/create-managers.ts`](../../create-managers.ts) | Creates the manager when `monitor.enabled`; passes `durableHost` for a V2 plugin input |
| [`src/v2/native-monitor-host.ts`](../../v2/native-monitor-host.ts) | `createNativeMonitorHost` — `DurableMonitorHost` over the host's `shell` and `storage`; undefined on Windows, without `storage`, or without `shell.create/get/output/remove` |
| [`src/v2/native-monitor-source.ts`](../../v2/native-monitor-source.ts) | `followShell` — polls a host command's output and maps its status to an `ExitResult` |
| [`src/plugin/event.ts`](../../plugin/event.ts) | Forwards session events to `monitorManager.handleEvent` |
| [`src/plugin/event-session-lifecycle.ts`](../../plugin/event-session-lifecycle.ts) | `stopSessionMonitors(sessionID)` on session teardown |
| [`create-transform-hooks.ts`](../../plugin/hooks/create-transform-hooks.ts) | `monitor-status-injector` Transform hook when enabled |
| [`background-agent/process-cleanup`](../background-agent/process-cleanup.ts) | Manager registers itself so plugin shutdown stops child-process watchers; daemon-backed ones are only detached |

## CONVENTIONS

- Dependency injection everywhere: scheduler, spawn, injector, and cleanup hooks are all overridable through `MonitorManagerDeps`; `manager.test.ts` drives time with a fake scheduler. `src/v2/native-monitor-restart.test.ts` covers restore and reload against a fake daemon.
- Monitor output is labeled untrusted in the envelope; the injected prompt tells the model not to follow instructions from process output.
- `monitor_start` is rejected for background sessions (`isBackgroundSession` check in `manager.ts`). Subagent sessions are allowed. A monitor started by a subagent is visible only to that subagent and its direct parent. The trusted session parent relationship sets the owner session for delivery, retention, cleanup, and capacity.
- Output delivery defers while a user message is in progress or a dispatch is settling; timing windows are named constants in `manager-internals.ts`.
- On a durable host each monitor has a stored record (`StoredMonitor`: shell ID, start time, runtime cap, `deliveredSeq`, `batchSeq`). The next instance reads the output again from its beginning to rebuild the ring and sequence numbers, and delivers only matching lines after `deliveredSeq`. The record is removed last, so an interrupted removal is repeated.
- A process that is gone after a server crash, a reboot or a stop without `--handoff` ends its monitor as `failed` with `terminationReason: "lost"` and one notice.
- A durable host merges stderr into stdout, so every line carries the `stdout` label. Only the child-process path keeps the two streams apart.
- On a plugin reload the new instance waits for the old one's `release()`, which includes a delivery on its way, before it restores anything. `shutdown()` waits at most 2 s for the same work: the host holds that delivery back until the reload is over, and the reload waits for `shutdown()`.

## ANTI-PATTERNS

- Never spawn watcher processes directly — go through `DurableMonitors` when a durable host exists, else `spawnMonitoredProcess` (process-group kill, grace period, max-runtime enforcement).
- Never wait without a bound in `shutdown()` for a delivery on a durable host, and never restore before the old instance's `release()`: the first stalls a reload, the second repeats lines.
- Never inject monitor output as a raw session message — always through `MonitorOutputInjector` + `prompt-async-gate`, or it races user turns.
- Never accept a match pattern without `createMonitorFilter` validation; unvetted regexes risk catastrophic backtracking on hot output paths.
- Never bypass the ring buffer counters when dropping lines; `monitor_output` consumers rely on drop accounting.
