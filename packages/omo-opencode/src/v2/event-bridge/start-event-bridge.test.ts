import { describe, expect, it, mock } from "bun:test"
import type { Hooks } from "@opencode-ai/plugin"
import type { V2SessionMessage } from "../context-types"
import { createFakePluginContext } from "../fake-plugin-context"
import { createSessionTracker } from "../session-tracker"
import { startEventBridge } from "./start-event-bridge"

type EventHook = NonNullable<Hooks["event"]>

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was not met in time")
}

function setup(sessionMessages: ReadonlyArray<V2SessionMessage> = []) {
  const fake = createFakePluginContext({ sessionMessages })
  const tracker = createSessionTracker()
  const warn = mock((_message: string) => {})
  const bridge = startEventBridge(fake.context, { tracker, warn, retryDelayMs: 1 })
  const seen: string[] = []
  const handler: EventHook = async ({ event }) => void seen.push(event.type)
  return { fake, tracker, warn, bridge, seen, handler }
}

const started = { type: "session.execution.started", data: { sessionID: "ses_1" } }
const succeeded = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } }

describe("startEventBridge", () => {
  for (const source of ["stream", "reconnect"] as const) {
    it(`delivers idle only at the current session location via ${source}`, async () => {
      const fake = createFakePluginContext({ directory: "/old" })
      const finish = Promise.withResolvers<undefined>()
      let directory = "/old"
      const observers = ["/old", "/new", "/unknown"].map((localDirectory) => {
        const busy = Promise.withResolvers<undefined>()
        const drained = Promise.withResolvers<undefined>()
        const tracker = createSessionTracker()
        const seen: string[] = []
        const afterIdle = { type: "session.execution.started", data: { sessionID: "ses_next" } }
        let subscriptions = 0
        const bridge = startEventBridge({
          ...fake.context,
          location: { ...fake.context.location, directory: localDirectory },
          session: {
            ...fake.context.session,
            get: async (input) => {
              if (localDirectory === "/unknown") throw new Error("location unavailable")
              return { ...(await fake.context.session.get(input)), location: { directory } }
            },
          },
          event: {
            async *subscribe(options) {
              if (++subscriptions === 1) {
                yield started
                await finish.promise
                if (source === "reconnect") return
                yield succeeded
              }
              yield afterIdle
              yield* fake.context.event.subscribe(options)
            },
          },
        }, { tracker, warn: () => {}, retryDelayMs: 1 })
        bridge.setHandler(async ({ event }) => {
          if (event.type === "session.status" && event.properties.sessionID === "ses_next") drained.resolve(undefined)
          else seen.push(event.type)
          if (seen.length === 1) busy.resolve(undefined)
        })
        return { bridge, busy, drained, seen, tracker }
      })
      try {
        await Promise.all(observers.map(({ busy }) => busy.promise))
        directory = "/new"
        fake.sessionHistory("ses_1").push({ type: "idle", id: "idle", outcome: "succeeded", time: { created: 1 } })
        finish.resolve(undefined)
        await Promise.all(observers.map(({ drained }) => drained.promise))

        expect(observers.map(({ seen }) => seen)).toEqual([
          ["session.status"],
          ["session.status", "session.status", "session.idle"],
          ["session.status"],
        ])
        for (const { tracker } of observers) expect(tracker.statuses()).toEqual({ ses_next: { type: "busy" } })
      } finally {
        finish.resolve(undefined)
        for (const { bridge } of observers) bridge.stop()
      }
    })
  }

  it("delivers the admitted user's model, agent and parts before assistant events", async () => {
    const ready = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<void>()
    const fake = createFakePluginContext({
      sessionAgent: "atlas",
      sessionInfo: { model: { providerID: "p", id: "model", variant: "high" } },
      sessionMessages: [{ type: "user", id: "user", text: "request", time: { created: 1 } }],
    })
    const context = {
      ...fake.context,
      event: {
        subscribe: async function* (options?: { signal?: AbortSignal }) {
          const stream = fake.context.event.subscribe(options)[Symbol.asyncIterator]()
          const next = stream.next()
          ready.resolve()
          let result = await next
          while (!result.done) {
            yield result.value
            result = await stream.next()
          }
        },
      },
    }
    const bridge = startEventBridge(context, { tracker: createSessionTracker(), warn: () => {} })
    const seen: unknown[] = []
    bridge.setHandler(async ({ event }) => {
      seen.push(event)
      if (seen.length === 2) delivered.resolve()
    })
    await ready.promise
    fake.emit({ type: "session.inbox.delivered", data: { sessionID: "s", inboxID: "user" } })
    fake.emit({
      type: "session.step.started",
      data: {
        sessionID: "s",
        assistantMessageID: "a",
        started: 2,
        agent: "atlas",
        model: { providerID: "p", id: "model" },
      },
    })
    await delivered.promise
    expect(seen[0]).toMatchObject({
      type: "message.updated",
      properties: {
        info: {
          id: "user",
          role: "user",
          agent: "atlas",
          model: { providerID: "p", modelID: "model", variant: "high" },
        },
        parts: [{ type: "text", text: "request" }],
      },
    })
    expect(seen[1]).toMatchObject({ type: "message.updated", properties: { info: { id: "a", role: "assistant" } } })
    bridge.stop()
  })
  describe("#given a handler", () => {
    it("#when host events arrive #then the handler gets the 1.x events in order and the tracker follows", async () => {
      // given
      const { fake, tracker, bridge, seen, handler } = setup()
      bridge.setHandler(handler)
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.emit(started)
      fake.emit(succeeded)
      await until(() => seen.length === 3)

      // then
      expect(seen).toEqual(["session.status", "session.status", "session.idle"])
      expect(tracker.statuses()).toEqual({})
      bridge.stop()
    })

    it("#when the handler throws #then it is reported and later events are still delivered", async () => {
      // given
      const { fake, warn, bridge } = setup()
      const delivered: string[] = []
      bridge.setHandler(async ({ event }) => {
        delivered.push(event.type)
        if (delivered.length === 1) throw new Error("hook exploded")
      })
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.emit(started)
      fake.emit(succeeded)
      await until(() => delivered.length === 3)

      // then
      expect(warn.mock.calls.some((call) => call[0].includes("hook exploded"))).toBe(true)
      bridge.stop()
    })

    it("#when the handler is slow #then the tracker still updates without waiting for it", async () => {
      // given
      const { fake, tracker, bridge } = setup()
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => (release = resolve))
      bridge.setHandler(async () => gate)
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.emit(started)

      // then
      await until(() => Object.keys(tracker.statuses()).length === 1)
      release()
      bridge.stop()
    })

    it("#when a child session is deleted #then the handler sees the parent it was created under", async () => {
      // given
      const { fake, bridge } = setup()
      const infos: unknown[] = []
      bridge.setHandler(async ({ event }) => {
        if (event.type === "session.deleted") infos.push((event.properties as { info: unknown }).info)
      })
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.emit({
        type: "session.created",
        data: {
          sessionID: "ses_child",
          parentID: "ses_parent",
          projectID: "p",
          location: { directory: "/w" },
          slug: "s",
          version: "2",
        },
      })
      fake.emit({ type: "session.deleted", data: { sessionID: "ses_child" } })
      await until(() => infos.length === 1)

      // then
      expect(infos).toEqual([{ id: "ses_child", parentID: "ses_parent" }])
      bridge.stop()
    })
  })

  describe("#given no handler yet", () => {
    it("#when events arrive #then the tracker learns them and nothing is dispatched", async () => {
      // given
      const { fake, tracker, bridge, seen } = setup()
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.emit(started)
      await until(() => Object.keys(tracker.statuses()).length === 1)

      // then
      expect(seen).toEqual([])
      bridge.stop()
    })
  })

  describe("#given the bridge is stopped", () => {
    it("#when stop is called #then the subscription ends and later events are ignored", async () => {
      // given
      const { fake, tracker, bridge, seen, handler } = setup()
      bridge.setHandler(handler)
      await until(() => fake.activeSubscribers() === 1)

      // when
      bridge.stop()
      await until(() => fake.activeSubscribers() === 0)
      fake.emit(started)
      await new Promise((resolve) => setTimeout(resolve, 20))

      // then
      expect(seen).toEqual([])
      expect(tracker.statuses()).toEqual({})
    })
  })
  describe("#given the host breaks the event stream", () => {
    it("#when the stream throws #then it resubscribes, warns, and later events are still delivered", async () => {
      // given
      const { fake, warn, bridge, seen, handler } = setup()
      bridge.setHandler(handler)
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.failSubscribers(new Error("Expected JSON value"))
      await until(() => warn.mock.calls.length > 0)
      await until(() => fake.activeSubscribers() === 1)
      fake.emit(started)
      await until(() => seen.length === 1)

      // then
      expect(seen).toEqual(["session.status"])
      expect(warn.mock.calls.some((call) => call[0].includes("Expected JSON value"))).toBe(true)
      bridge.stop()
    })

    it("#when the stream ends on its own #then it resubscribes without a warning", async () => {
      // given
      const { fake, warn, bridge, seen, handler } = setup()
      bridge.setHandler(handler)
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.endSubscribers()
      await until(() => fake.activeSubscribers() === 1)
      fake.emit(started)
      await until(() => seen.length === 1)

      // then
      expect(warn).not.toHaveBeenCalled()
      bridge.stop()
    })

    it("#when stop is called while it is waiting to retry #then it never resubscribes", async () => {
      // given
      const { fake, bridge } = setup()
      await until(() => fake.activeSubscribers() === 1)

      // when
      fake.failSubscribers(new Error("boom"))
      bridge.stop()
      await new Promise((resolve) => setTimeout(resolve, 30))

      // then
      expect(fake.activeSubscribers()).toBe(0)
    })

    it("#when a busy session finished while the stream was down #then its missed end is delivered after resubscribing", async () => {
      // given
      const finished: V2SessionMessage[] = [
        { type: "user", id: "msg_1", text: "go", time: { created: 1 } },
        {
          type: "idle",
          id: "msg_2",
          outcome: "failed",
          error: { type: "provider.no-route", message: "Model unavailable" },
          time: { created: 2 },
        },
      ]
      const { fake, tracker, bridge, handler } = setup(finished)
      const seen: string[] = []
      bridge.setHandler(async (input) => {
        await handler(input)
        seen.push(input.event.type)
      })
      await until(() => fake.activeSubscribers() === 1)
      fake.emit(started)
      await until(() => seen.length === 1)

      // when
      fake.failSubscribers(new Error("Expected JSON value"))
      await until(() => seen.length === 4)

      // then
      expect(seen).toEqual(["session.status", "session.error", "session.status", "session.idle"])
      expect(tracker.statuses()).toEqual({})
      bridge.stop()
    })

    it("#when a busy session is still running after the break #then nothing is synthesised for it", async () => {
      // given
      const running: V2SessionMessage[] = [{ type: "user", id: "msg_1", text: "go", time: { created: 1 } }]
      const { fake, tracker, bridge, seen, handler } = setup(running)
      bridge.setHandler(handler)
      await until(() => fake.activeSubscribers() === 1)
      fake.emit(started)
      await until(() => seen.length === 1)

      // when
      fake.failSubscribers(new Error("boom"))
      await until(() => fake.activeSubscribers() === 1)
      await new Promise((resolve) => setTimeout(resolve, 20))

      // then
      expect(seen).toEqual(["session.status"])
      expect(tracker.statuses()).toEqual({ ses_1: { type: "busy" } })
      bridge.stop()
    })
  })
})
