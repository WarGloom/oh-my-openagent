import { expect, test } from "bun:test"
import { mock } from "node:test"
import type { V2SyntheticInput } from "./context-types"
import { createFakePluginContext } from "./fake-plugin-context"
import { admitNativeTeamMessage } from "./native-team-jobs"

test("a lead FYI stays pending until a message requires lead action", async () => {
  const fake = createFakePluginContext()
  const calls: V2SyntheticInput[] = []
  const context = {
    ...fake.context,
    session: { ...fake.context.session, synthetic: async (input: V2SyntheticInput) => { calls.push(input) } },
  }
  const target = { teamRunId: "team", memberName: "lead" }
  const first = { sessionID: "lead-session", id: "fyi", text: "checks in progress", resume: false }
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    await admitNativeTeamMessage(context, first, target)
    mock.timers.tick(600_001)
    expect(calls.map(({ id, resume }) => [id, resume])).toEqual([["fyi", false]])
    await admitNativeTeamMessage(context, { sessionID: first.sessionID, id: "action", text: "assign a reviewer" }, target)
    expect(calls.map(({ id, resume }) => [id, resume])).toEqual([["fyi", false], ["action", true]])
  } finally {
    mock.timers.reset()
  }
})
