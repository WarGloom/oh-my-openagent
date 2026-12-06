import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mock } from "node:test"
import { createDashboardClient, type NativeDashboardState } from "./dashboard-client"
import type { DashboardSnapshot } from "./dashboard-channel"

function snapshot(sessionID: string): DashboardSnapshot {
  return {
    sessionID,
    revision: 1,
    activity: { agents: [], loop: null },
    teams: [],
    tasks: { counts: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 0, interrupt: 0 }, rows: [] },
    monitors: { counts: { starting: 0, running: 0, exited: 0, stopped: 0, failed: 0 }, rows: [] },
  }
}

function fixture() {
  type Event = {
    readonly location: { readonly directory: string }
    readonly data: { readonly sessionIDs?: string[]; readonly sessionID?: string; readonly revision?: number }
  }
  const handlers = new Map<string, (event: Event) => void>()
  const requests: {
    readonly sessionID: string
    readonly directory: string
    readonly reply: ReturnType<typeof Promise.withResolvers<DashboardSnapshot | null>>
  }[] = []
  const states: (NativeDashboardState | null)[] = []
  const waiting: (() => void)[] = []
  const nextRequest = () => {
    const signal = Promise.withResolvers<void>()
    waiting.push(signal.resolve)
    return signal.promise
  }
  const order: string[] = []
  const on = (type: string, callback: (event: Event) => void) => {
    order.push(type)
    handlers.set(type, callback)
    return () => {
      handlers.delete(type)
    }
  }
  const context = {
    client: {
      rpc: () => ({
        events: { on },
        get: (
          input: { readonly sessionID: string },
          options: { readonly location: { readonly directory: string } },
        ) => {
          order.push("get")
          const reply = Promise.withResolvers<DashboardSnapshot | null>()
          requests.push({ sessionID: input.sessionID, directory: options.location.directory, reply })
          for (const resolve of waiting.splice(0)) resolve()
          return reply.promise
        },
      }),
    },
    data: {
      on,
      session: {
        get: (id: string) =>
          id === "missing" ? undefined : { location: { directory: id === "b" ? "/project-b" : "/project-a" } },
      },
    },
  }
  const client: ReturnType<typeof createDashboardClient> = Reflect.apply(createDashboardClient, undefined, [
    context,
    (state: NativeDashboardState | null) => states.push(state),
  ])
  const changed = (directory: string, sessionIDs?: string[]) =>
    handlers.get("changed")?.({
      location: { directory },
      data: { revision: 0, ...(sessionIDs === undefined ? {} : { sessionIDs }) },
    })
  return { client, states, requests, handlers, order, changed, nextRequest }
}

describe("native dashboard RPC consumer", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it("subscribes first and accepts only the selected location and relevant invalidations including reset", async () => {
    const f = fixture()
    try {
      const initial = f.client.select("a")
      expect(f.order.indexOf("changed")).toBeLessThan(f.order.indexOf("get"))
      expect(f.requests[0]?.directory).toBe("/project-a")
      f.requests[0]?.reply.resolve(snapshot("a"))
      await initial
      f.changed("/project-b", ["a"])
      f.changed("/project-a", ["other"])
      f.changed("/project-a", [])
      expect(f.requests).toHaveLength(1)
      f.changed("/project-a", ["a"])
      expect(f.requests).toHaveLength(2)
      const reset = f.nextRequest()
      f.requests[1]?.reply.resolve(snapshot("a"))
      await f.requests[1]?.reply.promise
      f.changed("/project-a")
      await reset
      expect(f.requests).toHaveLength(3)
      f.requests[2]?.reply.resolve(null)
      await f.requests[2]?.reply.promise
      expect(f.states.at(-1)).toBeNull()
    } finally {
      f.client.dispose()
    }
  })

  it("loads a new selection at once and rejects stale responses after rapid navigation and reconnect", async () => {
    const f = fixture()
    try {
      const first = f.client.select("a")
      f.changed("/project-a", ["a"])
      const next = f.client.select("b")
      expect(f.states.at(-1)).toEqual({ kind: "loading" })
      expect(f.requests.map((request) => request.sessionID)).toEqual(["a", "b"])
      f.requests[1]?.reply.resolve(snapshot("b"))
      await next
      f.requests[0]?.reply.resolve(snapshot("a"))
      await first
      expect(f.requests).toHaveLength(2)
      expect(f.states.at(-1)).toEqual({ kind: "ready", snapshot: snapshot("b") })
      f.handlers.get("server.connected")?.({ location: { directory: "/unrelated-global-feed" }, data: {} })
      expect(f.requests[2]?.directory).toBe("/project-b")
      f.requests[2]?.reply.resolve(null)
      await f.requests[2]?.reply.promise
      expect(f.states.at(-1)).toBeNull()
    } finally {
      f.client.dispose()
    }
  })

  it("#given a slow load #when a burst of changed events arrives #then one trailing load follows and ends ready", async () => {
    // given
    const f = fixture()
    try {
      const request = f.client.select("a")
      // when
      for (let i = 0; i < 5; i++) f.changed("/project-a", ["a"])
      expect(f.requests).toHaveLength(1)
      const trailing = f.nextRequest()
      f.requests[0]?.reply.resolve(snapshot("a"))
      await trailing
      f.requests[1]?.reply.resolve({ ...snapshot("a"), revision: 2 })
      await request
      // then
      expect(f.requests).toHaveLength(2)
      expect(f.states.at(-1)).toEqual({ kind: "ready", snapshot: { ...snapshot("a"), revision: 2 } })
    } finally {
      f.client.dispose()
    }
  })

  it("#given a failed first load #when the backoff elapses #then it reaches ready without user action", async () => {
    // given
    const f = fixture()
    try {
      const request = f.client.select("a")
      f.requests[0]?.reply.reject(new Error("503 while plugins boot"))
      await request
      expect(f.states.at(-1)).toEqual({ kind: "loading" })
      // when
      mock.timers.tick(500)
      expect(f.requests).toHaveLength(2)
      f.requests[1]?.reply.resolve(snapshot("a"))
      await f.requests[1]?.reply.promise
      // then
      expect(f.states).toEqual([{ kind: "loading" }, { kind: "ready", snapshot: snapshot("a") }])
    } finally {
      f.client.dispose()
    }
  })

  it("#given a ready snapshot #when a reload fails #then the snapshot stays until a retry succeeds", async () => {
    // given
    const f = fixture()
    try {
      const request = f.client.select("a")
      f.requests[0]?.reply.resolve(snapshot("a"))
      await request
      f.changed("/project-a", ["a"])
      // when
      f.requests[1]?.reply.reject(new Error("499 client cancelled"))
      await f.requests[1]?.reply.promise.catch(() => undefined)
      await Promise.resolve()
      // then
      expect(f.states.at(-1)).toEqual({ kind: "ready", snapshot: snapshot("a") })
      mock.timers.tick(500)
      expect(f.requests).toHaveLength(3)
    } finally {
      f.client.dispose()
    }
  })

  it("#given a spent retry budget #when the server stays down #then it shows the error and later recovers by itself", async () => {
    // given
    const f = fixture()
    try {
      const declared = () => Object.assign(new Error("private backend payload"), { name: "BadRequest" })
      const request = f.client.select("a")
      f.requests[0]?.reply.reject(declared())
      await request
      for (const delay of [500, 1_000, 2_000, 4_000]) {
        expect(f.states.at(-1)).toEqual({ kind: "loading" })
        mock.timers.tick(delay)
        const next = f.requests.at(-1)
        next?.reply.reject(declared())
        await next?.reply.promise.catch(() => undefined)
        await Promise.resolve()
      }
      // when
      expect(f.requests).toHaveLength(5)
      expect(f.states.at(-1)).toEqual({ kind: "error", message: "BadRequest" })
      mock.timers.tick(29_999)
      expect(f.requests).toHaveLength(5)
      mock.timers.tick(1)
      f.requests[5]?.reply.resolve(snapshot("a"))
      await f.requests[5]?.reply.promise
      // then
      expect(f.states.at(-1)).toEqual({ kind: "ready", snapshot: snapshot("a") })
      mock.timers.tick(120_000)
      expect(f.requests).toHaveLength(6)
    } finally {
      f.client.dispose()
    }
  })

  it.each([
    ["dispose", (f: ReturnType<typeof fixture>) => f.client.dispose()],
    ["session change", (f: ReturnType<typeof fixture>) => void f.client.select("missing")],
  ] as const)("#given a pending backoff #when %s happens #then the retry never runs or publishes", async (_name, interrupt) => {
    // given
    const f = fixture()
    try {
      const request = f.client.select("a")
      f.requests[0]?.reply.reject(new Error("transient"))
      await request
      expect(f.states.at(-1)).toEqual({ kind: "loading" })
      // when
      interrupt(f)
      const published = f.states.length
      mock.timers.tick(120_000)
      // then
      expect(f.requests).toHaveLength(1)
      expect(f.states).toHaveLength(published)
    } finally {
      f.client.dispose()
    }
  })

  it("clears missing metadata and ignores work after disposal", async () => {
    const f = fixture()
    await f.client.select("missing")
    expect(f.states.at(-1)).toBeNull()
    expect(f.requests).toHaveLength(0)
    const pending = f.client.select("b")
    f.client.dispose()
    const before = f.states.length
    f.requests[0]?.reply.resolve(snapshot("b"))
    await pending
    expect(f.states).toHaveLength(before)
    expect(f.handlers.size).toBe(0)
  })

  it("clears a deleted selected session before its pending reply can restore it", async () => {
    const f = fixture()
    try {
      const pending = f.client.select("a")
      f.handlers.get("session.deleted")?.({ location: { directory: "/project-a" }, data: { sessionID: "a" } })
      f.requests[0]?.reply.resolve(snapshot("a"))
      await pending
      expect(f.states.at(-1)).toBeNull()
    } finally {
      f.client.dispose()
    }
  })
})
