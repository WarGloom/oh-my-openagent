import { describe, expect, test } from "bun:test"

import type { BackgroundTask } from "../../features/background-agent"
import type { BackgroundOutputClient } from "./clients"
import { formatTaskResult } from "./task-result-format"

function createTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "task-1",
    sessionId: "ses-1",
    parentSessionId: "main-1",
    parentMessageId: "msg-1",
    description: "background task",
    prompt: "do work",
    agent: "test-agent",
    status: "completed",
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    completedAt: new Date("2026-01-01T00:00:05.000Z"),
    ...overrides,
  }
}

describe("formatTaskResult", () => {
  test("returns assistant session errors instead of masking them as success text", async () => {
    const task = createTask()
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: {
                role: "assistant",
                time: { created: 1 },
                error: { data: { message: "Forbidden: Selected provider is forbidden" } },
              },
              parts: [],
            },
          ],
        }),
      },
    }

    const output = await formatTaskResult(task, client)

    expect(output).toContain("Session error")
    expect(output).toContain("Forbidden: Selected provider is forbidden")
  })

  test("ignores an aborted earlier turn when a later assistant turn completed the task", async () => {
    //#given a same-session fallback: the first turn was aborted, the retried turn produced the report
    const task = createTask()
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [
            {
              info: {
                role: "assistant",
                time: { created: 1 },
                error: { name: "MessageAbortedError", data: { message: "Aborted" } },
              },
              parts: [],
            },
            {
              info: { role: "assistant", time: { created: 2 } },
              parts: [{ type: "text", text: "Final report: fix landed" }],
            },
          ],
        }),
      },
    }

    //#when
    const output = await formatTaskResult(task, client)

    //#then
    expect(output).not.toContain("Session error")
    expect(output).not.toContain("Aborted")
    expect(output).toContain("Final report: fix landed")
  })

  test("marks a completed task with no text output as an empty result instead of a plain success body", async () => {
    //#given
    const task = createTask({ id: "task-empty", sessionId: "ses-empty" })
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({
          data: [{ info: { role: "assistant", time: { created: 1 } }, parts: [{ type: "tool", tool: "bash" }] }],
        }),
      },
    }

    //#when
    const output = await formatTaskResult(task, client)

    //#then
    expect(output).toContain("Empty result: the task's new messages contain no text output.")
    expect(output).not.toContain("(No text output)")
  })
})

describe("formatTaskResult launch denial", () => {
  test("#given an empty child session from a blocked launch #when formatting #then the denial line is shown with the no-messages marker", async () => {
    const task = createTask({
      status: "error",
      launchDenial: {
        kind: "permission-denied",
        permission: "skill",
        resources: ["codebase-memory"],
        phase: "before-model-execution",
      },
    })
    const client: BackgroundOutputClient = {
      session: {
        messages: async () => ({ data: [] }),
      },
    }

    const output = await formatTaskResult(task, client)

    expect(output).toContain('Launch blocked: skill "codebase-memory" was denied. Model execution did not start.')
    expect(output).toContain("(No messages found)")
  })
})
