import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createPluginDispose } from "../../plugin-dispose"
import { settleBackgroundFileWrites } from "../../shared/background-file-writes"
import { stallWritesTo } from "../../testing/stalled-file.test-support"
import { AGENT_USAGE_REMINDER_STORAGE, BASH_CALL_THRESHOLD } from "./constants"
import { createAgentUsageReminderHook } from "./index"

describe("agent-usage-reminder persistence", () => {
  let sessionID: string
  let statePath: string
  let hook: ReturnType<typeof createAgentUsageReminderHook>

  beforeEach(() => {
    sessionID = `persistence-${randomUUID()}`
    statePath = join(AGENT_USAGE_REMINDER_STORAGE, `${sessionID}.json`)
    hook = createAgentUsageReminderHook(unsafeTestValue<PluginInput>({}))
  })

  afterEach(() => {
    rmSync(statePath, { force: true })
  })

  async function runBash(): Promise<string> {
    const output = { title: "", output: "", metadata: {} }
    await hook["tool.execute.after"]({ tool: "bash", sessionID, callID: randomUUID() }, output)
    return output.output
  }

  it.skipIf(process.platform === "win32")(
    "returns from the tool call while a write is stalled, and shutdown waits for the latest state",
    async () => {
      // given
      await runBash()
      await settleBackgroundFileWrites()
      const stalled = stallWritesTo(statePath)
      const dispose = createPluginDispose({
        backgroundManager: { shutdown: () => {} },
        skillMcpManager: { disconnectAll: async () => {} },
        disposeHooks: () => {},
      })

      // when
      const outputs = [await runBash(), await runBash()]
      const written = await stalled.release(dispose)

      // then
      expect(outputs[1]).toContain("[Agent Usage Reminder")
      expect([...written.matchAll(/"bashCallCount": (\d+)/g)].map((match) => match[1])).toEqual(["2", "3"])
    },
  )

  it("does not bring the file back when a tool call finishes after session.deleted", async () => {
    // given
    await runBash()

    // when
    await hook.event({ event: { type: "session.deleted", properties: { info: { id: sessionID } } } })
    await runBash()
    await settleBackgroundFileWrites()

    // then
    expect(existsSync(statePath)).toBe(false)
  })

  it("stops writing once further bash calls cannot change a reminder", async () => {
    // given
    for (let call = 0; call < BASH_CALL_THRESHOLD; call += 1) await runBash()
    await settleBackgroundFileWrites()
    expect(JSON.parse(readFileSync(statePath, "utf-8"))).toMatchObject({ bashCallCount: 3, reminderCount: 1 })
    rmSync(statePath)

    // when
    await runBash()
    await settleBackgroundFileWrites()

    // then
    expect(existsSync(statePath)).toBe(false)
  })
})
