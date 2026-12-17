import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import type { V2Event, V2PluginContext } from "../context-types"
import { EXECUTION_ENDED, type SessionTracker } from "../session-tracker"
import { toV1Events } from "./translate-events"
import { createMessageEvents } from "./message-events"
import { translateMessages } from "../client-facade/translate-messages"
import { isRecord } from "../../shared/record-type-guard"

type EventHook = NonNullable<Hooks["event"]>
type HookEvent = Parameters<EventHook>[0]["event"]
type ForeignTerminalHandler = (input: {
  readonly sessionID: string
  readonly events: readonly HookEvent[]
  readonly succeeded: boolean
  readonly signal: AbortSignal
}) => Promise<void>

export const foreignTerminalHandlers = new WeakMap<PluginInput, ForeignTerminalHandler>()

export type EventBridge = {
  /** Sets (or clears) the V1 `event` hook; events before this is set only update the tracker. */
  readonly setHandler: (handler: EventHook | undefined, onForeignTerminal?: ForeignTerminalHandler) => void
  readonly setInterceptor: (interceptor: ((event: V2Event) => Promise<boolean>) | undefined) => void
  readonly stop: () => void
}

export type EventBridgeDeps = {
  readonly tracker: SessionTracker
  readonly warn: (message: string) => void
  readonly observeActivity?: (event: V2Event) => void
  /** First wait before resubscribing after the stream breaks; doubles up to MAX_RETRY_DELAY_MS. */
  readonly retryDelayMs?: number
}

const DEFAULT_RETRY_DELAY_MS = 100
const MAX_RETRY_DELAY_MS = 2_000

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

/**
 * Subscribes to the 2.x event stream. Each event updates the tracker immediately, then its 1.x
 * equivalents are queued for the V1 `event` hook and delivered in order, one at a time, so a slow
 * or failing hook never delays the tracker or drops later events.
 *
 * The host can break the stream (it has thrown "Expected JSON value" mid-run) and the events in
 * flight are lost. The bridge resubscribes with a short backoff, and each time it does it checks
 * the sessions it believed busy: one whose log now ends in an `idle` entry finished while the
 * stream was down, so its missed end event is replayed from that entry.
 */
export function startEventBridge(context: V2PluginContext, deps: EventBridgeDeps): EventBridge {
  const abort = new AbortController()
  const messages = createMessageEvents()
  let handler: EventHook | undefined
  let onForeignTerminal: ForeignTerminalHandler | undefined
  let interceptor: ((event: V2Event) => Promise<boolean>) | undefined
  let queue: Promise<void> = Promise.resolve()

  const deliver = async (event: HookEvent): Promise<void> => {
    try {
      await handler?.({ event })
    } catch (error) {
      deps.warn(`event hook failed on ${event.type}: ${messageOf(error)}`)
    }
  }

  const handle = (event: V2Event): void => {
    deps.observeActivity?.(event)
    if (event.type === "session.inbox.delivered" && isRecord(event.data) && typeof event.data.sessionID === "string") {
      const { sessionID, inboxID } = event.data
      queue = queue
        .then(async () => {
          const [history, session] = await Promise.all([
            context.session.context({ sessionID }),
            context.session.get({ sessionID }),
          ])
          const translated = translateMessages({
            messages: history,
            sessionID,
            directory: session.location.directory,
            worktree: context.location.project.directory,
            initial: { agent: session.agent ?? "", model: session.model },
          })
          const message = translated.find((entry) => entry.info.id === inboxID)
          if (message && !abort.signal.aborted)
            await handler?.({
              event: {
                type: "message.updated",
                properties: { sessionID, info: message.info, parts: message.parts },
              } as HookEvent,
            })
        })
        .catch((error: unknown) => deps.warn(`delivered message translation failed: ${messageOf(error)}`))
      return
    }
    if (EXECUTION_ENDED.has(event.type)) {
      messages.translate(event)
      deps.tracker.observe(event)
      if (!isRecord(event.data) || typeof event.data.sessionID !== "string") return
      const { sessionID } = event.data
      // Clear or capture native watchdog state before a later execution event replaces it.
      const intercept = interceptor
      const observation = event.type !== "session.execution.failed" ? intercept?.(event) : undefined
      const observed = observation?.catch((error: unknown) => {
        deps.warn(`native event observer failed: ${messageOf(error)}`)
        return false
      })
      queue = queue
        .then(async () => {
          if (abort.signal.aborted) return
          // Terminal events on this stream are global, including those reconstructed on reconnect.
          let local: boolean
          try {
            const { location } = await context.session.get({ sessionID })
            local =
              location.directory === context.location.directory && location.workspaceID === context.location.workspaceID
          } catch {
            // Lookup failures are not evidence of ownership. Avoid logging host response payloads.
            deps.warn("could not resolve session location for terminal event")
            return
          }
          if (abort.signal.aborted) return
          if (!local) {
            await onForeignTerminal?.({
              sessionID,
              events: toV1Events(event, deps.tracker) as HookEvent[],
              succeeded: event.type === "session.execution.succeeded",
              signal: abort.signal,
            })
            return
          }
          try {
            if (event.type !== "session.execution.succeeded" && (await (observed ?? intercept?.(event)))) return
          } catch (error) {
            deps.warn(`native recovery failed: ${messageOf(error)}`)
          }
          for (const v1 of toV1Events(event, deps.tracker)) await deliver(v1 as HookEvent)
        })
        .catch((error: unknown) => deps.warn(`event hook failed: ${messageOf(error)}`))
      return
    }
    if (interceptor)
      void interceptor(event).catch((error: unknown) => deps.warn(`native event observer failed: ${messageOf(error)}`))
    const translated = [...messages.translate(event), ...toV1Events(event, deps.tracker)]
    deps.tracker.observe(event)
    for (const v1 of translated) queue = queue.then(() => deliver(v1 as HookEvent))
  }

  const reconcile = async (): Promise<void> => {
    for (const sessionID of Object.keys(deps.tracker.statuses())) {
      try {
        const log = await context.session.context({ sessionID })
        const last = log[log.length - 1]
        if (last?.type !== "idle" || abort.signal.aborted) continue
        const outcome = last.outcome ?? "succeeded"
        handle({
          type: `session.execution.${outcome}`,
          data: {
            sessionID,
            ...(outcome === "failed" ? { error: last.error } : {}),
            ...(outcome === "interrupted" ? { reason: "user" } : {}),
          },
        })
      } catch (error) {
        deps.warn(`could not check session ${sessionID} after the event stream broke: ${messageOf(error)}`)
      }
    }
  }

  void (async () => {
    let failures = 0
    let wasBroken = false
    while (!abort.signal.aborted) {
      try {
        if (wasBroken) void reconcile()
        for await (const event of context.event.subscribe({ signal: abort.signal })) {
          failures = 0
          handle(event)
        }
      } catch (error) {
        if (abort.signal.aborted) break
        deps.warn(`event subscription failed: ${messageOf(error)}`)
      }
      if (abort.signal.aborted) break
      wasBroken = true
      failures += 1
      await sleep(
        Math.min((deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS) * 2 ** (failures - 1), MAX_RETRY_DELAY_MS),
        abort.signal,
      )
    }
  })()

  return {
    setInterceptor: (next) => {
      interceptor = next
    },
    setHandler: (next, foreign) => {
      handler = next
      onForeignTerminal = foreign
    },
    stop: () => {
      abort.abort()
      messages.clear()
      handler = undefined
      onForeignTerminal = undefined
      interceptor = undefined
    },
  }
}
