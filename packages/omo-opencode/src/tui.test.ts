/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { TuiSlotPlugin } from "@opencode-ai/plugin/tui"
import { unsafeTestValue } from "../../../test-support/unsafe-test-value"

import { MIRROR_SCHEMA_VERSION, POLL_INTERVAL_MS } from "./features/tui-sidebar/constants"
import { writeMirror } from "./features/tui-sidebar/mirror-io"
import { writeSessionJobsMirror } from "./features/tui-sidebar/session-jobs-mirror"
import { describeView } from "./features/tui-sidebar/render-view"
import { TeamSessionCache } from "./features/tui-sidebar/team-session-cache"
import type { TuiRuntimeSnapshot } from "./features/tui-sidebar/snapshot-schema"
import { currentTeamSessionId, materializeReactive, navigateToTeamSession, readView } from "./tui"

type SolidNode = {
  readonly tag: string
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

type SidebarApiForTest = {
  readonly state: {
    readonly path: {
      readonly directory: string
    }
    readonly session: {
      readonly get: () => undefined
      readonly messages: () => []
      readonly status: () => { readonly type: "idle" }
      readonly permission: () => []
      readonly question: () => []
    }
  }
  readonly theme: {
    readonly current: Record<string, unknown>
  }
  readonly route: {
    readonly current: {
      readonly name: string
      readonly params?: Record<string, unknown>
    }
    readonly navigate: () => void
  }
  readonly slots: {
    readonly register: (registration: TuiSlotPlugin) => string
  }
  readonly client: {
    readonly session: {
      readonly list: () => Promise<{ readonly data: [] }>
      readonly create: () => Promise<{ readonly data: undefined }>
      readonly abort: () => Promise<{ readonly data: true }>
      readonly delete: () => Promise<{ readonly data: true }>
    }
  }
  readonly keymap: {
    readonly registerLayer: () => () => void
  }
  readonly mode: {
    readonly current: () => string
  }
  readonly event: {
    readonly on: () => () => void
  }
  readonly ui: {
    readonly Prompt: () => undefined
    readonly Slot: () => undefined
    readonly toast: () => void
  }
  readonly renderer: {
    readonly requestRender: () => void
  }
  readonly lifecycle: {
    readonly signal: AbortSignal
    readonly onDispose: (dispose: () => void) => () => void
  }
}

function snapshotWithActivity(tempDir: string, withActivity = true): TuiRuntimeSnapshot {
  return {
    version: MIRROR_SCHEMA_VERSION,
    projectDir: tempDir,
    updatedAt: Date.now(),
    activeAgents: [],
    loop: withActivity
      ? {
          kind: "live",
          goalsDone: 1,
          goalsTotal: 2,
          pass: 3,
          fail: 0,
          pending: 1,
          blocked: 0,
          activeGoal: "keep ULW visible",
        }
      : null,
    teams: withActivity
      ? [
          {
            name: "stable-session-team",
            leadSessionId: "ses-team",
            members: [{ name: "teammate", status: "running", work: "keep Team visible", sessionId: "ses-team" }],
          },
        ]
      : [],
  }
}

describe("TUI sidebar polling", () => {
  let tempDir = ""
  const originalSetTimeout = globalThis.setTimeout
  const originalXdgDataHome = process.env.XDG_DATA_HOME

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omo-tui-test-"))
    process.env.XDG_DATA_HOME = join(tempDir, "xdg")
  })

  afterEach(() => {
    globalThis.setTimeout = originalSetTimeout
    if (originalXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = originalXdgDataHome
    }
    mock.restore()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("#given the TUI plugin starts #when it registers the sidebar slot #then an initial render is requested immediately", async () => {
    // given
    const calls: string[] = []
    const disposers: (() => void)[] = []
    let registration: TuiSlotPlugin | undefined
    let scheduledTicks: Array<() => void | Promise<void>> = []
    let renderFailure: string | undefined

    globalThis.setTimeout = ((callback: () => void | Promise<void>, delay?: number) => {
      if (delay === POLL_INTERVAL_MS) {
        scheduledTicks.push(callback)
        return 1 as unknown as ReturnType<typeof setTimeout>
      }
      return originalSetTimeout(callback, delay)
    }) as typeof setTimeout

    const { default: tuiModule } = await import("./tui")
    const solid = await import("@opentui/solid")

    const api = {
      state: {
        path: { directory: tempDir },
        session: {
          get: () => undefined,
          messages: () => [],
          status: () => ({ type: "idle" as const }),
          permission: () => [],
          question: () => [],
        },
      },
      theme: { current: {} },
      slots: {
        register: (nextRegistration: TuiSlotPlugin): string => {
          calls.push("register")
          registration = nextRegistration
          return "omo-sidebar-slot"
        },
      },
      client: {
        session: {
          list: async () => ({ data: [] }),
          create: async () => ({ data: undefined }),
          abort: async () => ({ data: true as const }),
          delete: async () => ({ data: true as const }),
        },
      },
      keymap: {
        registerLayer: (): (() => void) => () => undefined,
      },
      mode: {
        current: () => "base",
      },
      route: { current: { name: "session" as const, params: { sessionID: "ses-jobs" } }, navigate: () => undefined },
      event: {
        on: (): (() => void) => () => undefined,
      },
      ui: {
        Prompt: () => undefined,
        Slot: () => undefined,
        toast: () => undefined,
      },
      renderer: {
        requestRender: (): void => {
          calls.push("render")
          if (renderFailure !== undefined) throw renderFailure
        },
      },
      lifecycle: {
        signal: new AbortController().signal,
        onDispose: (dispose: () => void): (() => void) => {
          disposers.push(dispose)
          return () => undefined
        },
      },
    } satisfies SidebarApiForTest

    // when
    await Reflect.apply(tuiModule.tui, undefined, [api, undefined, {}])
    expect(scheduledTicks).toHaveLength(1)
    const activeTick = scheduledTicks.at(-1)
    expect(activeTick?.name).toBe("tick")
    scheduledTicks = []

    // then
    expect(calls).toEqual(["register", "register", "render"])
    expect(registration).toBeDefined()
    if (!registration) {
      throw new Error("sidebar slot was not registered")
    }
    expect(registration.order).toBe(900)
    expect(Object.keys(registration.slots)).toEqual(["sidebar_content"])
    const renderSidebar = registration.slots.sidebar_content
    if (!renderSidebar) throw new Error("sidebar slot has no renderer")

    const mountedSidebar = await solid.testRender(
      () => renderSidebar({ theme: unsafeTestValue(api.theme) }, { session_id: "ses-jobs" }),
      { width: 80, height: 30 },
    )
    try {
      await writeSessionJobsMirror(tempDir, "ses-jobs", [
        { title: "runtime-job", status: "running", toolCalls: 0, lastTool: null },
      ])
      if (!activeTick) throw new Error("sidebar poll was not scheduled")
      await activeTick()
      expect(calls).toEqual(["register", "register", "render", "render"])
      await mountedSidebar.renderOnce()
      expect(mountedSidebar.captureCharFrame()).toContain("runtime-job")

      await writeSessionJobsMirror(tempDir, "ses-jobs", [])
      const idleTick = scheduledTicks.at(-1)
      if (!idleTick) throw new Error("next sidebar poll was not scheduled")
      scheduledTicks = []
      await idleTick()
      expect(calls).toEqual(["register", "register", "render", "render", "render"])
      await mountedSidebar.renderOnce()
      expect(mountedSidebar.captureCharFrame()).not.toContain("runtime-job")

      await writeSessionJobsMirror(tempDir, "ses-jobs", [
        { title: "runtime-job", status: "running", toolCalls: 0, lastTool: null },
      ])
      const failingTick = scheduledTicks.at(-1)
      if (!failingTick) throw new Error("next sidebar poll was not scheduled")
      scheduledTicks = []
      renderFailure = "renderer is gone"
      await failingTick()
      expect(calls).toHaveLength(6)
      expect(scheduledTicks).toHaveLength(1)
    } finally {
      for (const dispose of disposers) dispose()
      mountedSidebar.renderer.destroy()
    }
  })

  it("#given sidebar state changes after the slot mounts #when the host renders again #then the sidebar output is current", async () => {
    // given
    const { registerSidebarContentSlot } = await import("./tui")
    let state = "initial"
    let registration: { readonly slots: { readonly sidebar_content: () => unknown } } | undefined
    let mountedOutput: unknown
    let renderedOutput: unknown
    let requestRender = (): void => undefined
    registerSidebarContentSlot({
      registerSlot: (nextRegistration) => {
        registration = nextRegistration
      },
      requestRender: () => {
        requestRender = () => {
          if (typeof mountedOutput === "function") {
            renderedOutput = (mountedOutput as () => string)()
          }
        }
      },
      renderSidebar: () => state,
    })

    // when
    if (!registration) throw new Error("sidebar slot was not registered")
    mountedOutput = registration.slots.sidebar_content()
    const initialOutput = (mountedOutput as () => string)()
    state = "updated"
    // requestRender is the host's signal; Solid re-evaluates the returned child accessor.
    renderedOutput = undefined
    requestRender()

    // then
    expect(initialOutput).toBe("initial")
    expect(renderedOutput).toBe("updated")
  })

  it("#given an unexpected Error during polling #when the poll error handler runs #then the error is logged", async () => {
    // given
    const pollError = new TypeError("view derivation failed")
    const reportedErrors: Error[] = []
    const { handleTuiPollError } = await import("./tui")

    // when
    handleTuiPollError(pollError, (error) => {
      reportedErrors.push(error)
    })

    // then
    expect(reportedErrors).toEqual([pollError])
  })

  it("#given a non-Error throw during polling #when the poll error handler runs #then it is reported as an Error", async () => {
    // given
    const reportedErrors: Error[] = []
    const { handleTuiPollError } = await import("./tui")

    // when
    handleTuiPollError("bad poll state", (error) => {
      reportedErrors.push(error)
    })

    // then
    expect(reportedErrors).toEqual([new Error("bad poll state")])
  })

  it("#given a Team member session id #when navigating #then it opens the OpenCode session route", () => {
    // given
    const navigations: Array<{ readonly name: string; readonly params: Record<string, unknown> | undefined }> = []

    // when
    navigateToTeamSession(
      {
        navigate: (name, params): void => {
          navigations.push({ name, params })
        },
      },
      "ses-member",
    )

    // then
    expect(navigations).toEqual([{ name: "session", params: { sessionID: "ses-member" } }])
  })

  it("#given home and session routes #when selecting Team cache scope #then only session routes provide a cache key", () => {
    // given
    const routes = [
      { current: { name: "home" as const } },
      { current: { name: "session" as const, params: { sessionID: "ses-member" } } },
      { current: { name: "settings", params: {} } },
    ]

    // when
    const sessionIds = routes.map((route) => currentTeamSessionId(route))

    // then
    expect(sessionIds).toEqual([null, "ses-member", null])
  })

  it("#given stable ULW and Team mirror state #when deriving the sidebar view #then their rendered output is characterized", async () => {
    // given
    await writeMirror(tempDir, snapshotWithActivity(tempDir))

    // when
    const view = await readView(tempDir, "ses-team", new TeamSessionCache())
    const description = describeView(view)

    // then
    expect(view.kind).toBe("active")
    expect(description).toContain("ULW")
    expect(description).toContain("Team (1)")
  })

  it("#given a monitor-only session mirror #when switching current routes #then only that session's sidebar shows monitors", async () => {
    // given
    await writeMirror(tempDir, snapshotWithActivity(tempDir, false))
    await writeSessionJobsMirror(tempDir, "ses-monitor", [], Date.now(), ["build-watch"])
    const teamCache = new TeamSessionCache()

    // when
    const current = await readView(tempDir, "ses-monitor", teamCache)
    const unrelated = await readView(tempDir, "ses-other", teamCache)
    const home = await readView(tempDir, null, teamCache)

    // then
    expect(current.kind).toBe("active")
    expect(describeView(current)).toBe("monitors 1\nbuild-watch")
    expect(unrelated.kind).toBe("idle")
    expect(home.kind).toBe("idle")
  })
})

describe("reactive sidebar materialization", () => {
  it("#given a changing node accessor #when the sidebar root is created #then node construction remains reactive", () => {
    // given
    let readCount = 0
    const solid = {
      createElement: (tag: string): SolidNode => ({ tag, props: {}, children: [] }),
      insert: (parent: SolidNode, child: unknown): void => {
        parent.children.push(child)
      },
      setProp: (node: SolidNode, name: string, value: unknown): void => {
        node.props[name] = value
      },
    }

    // when
    const root = materializeReactive(() => {
      readCount += 1
      return []
    }, solid)

    // then
    expect(readCount).toBe(0)
    expect(root.children[0]).toBeFunction()
    Reflect.apply(root.children[0] as () => SolidNode, undefined, [])
    expect(readCount).toBe(1)
  })
})
