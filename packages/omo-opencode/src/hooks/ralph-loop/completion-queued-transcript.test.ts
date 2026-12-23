import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { appendFileInBackground } from "../../shared/background-file-writes"
import { handleCompletionIfDetected } from "./event-handler-completion"
import type { RalphLoopEventHandlerOptions } from "./event-handler-types"

describe("completion promise in a transcript entry that is still queued", () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "omo-ralph-queued-"))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it("is detected on session idle", async () => {
    // given
    const transcriptPath = join(directory, "missing", "transcript.jsonl")
    const ctx = unsafeTestValue<PluginInput>({ client: { session: { messages: async () => ({ data: [] }) } } })
    const options = unsafeTestValue<RalphLoopEventHandlerOptions>({
      directory,
      apiTimeoutMs: 1_000,
      getTranscriptPath: () => transcriptPath,
      loopState: { clear: () => true },
    })
    appendFileInBackground(
      transcriptPath,
      `${JSON.stringify({ type: "assistant", content: "<promise>COMPLETE</promise>" })}\n`,
    )

    // when
    const detected = await handleCompletionIfDetected(ctx, options, {
      sessionID: "session-123",
      state: {
        active: true,
        iteration: 1,
        completion_promise: "COMPLETE",
        started_at: "2026-12-23T00:00:00.000Z",
        prompt: "Build something",
      },
      verificationSessionID: undefined,
      runtimeErrorRetriedSessions: new Map(),
    })

    // then
    expect(detected).toBe(true)
  })
})
