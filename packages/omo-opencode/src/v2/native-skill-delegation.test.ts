import { expect, test } from "bun:test"
import { createFakePluginContext } from "./fake-plugin-context"
import { createPluginInput } from "./create-plugin-input"
import { createSessionTracker } from "./session-tracker"
import { activateNativeSubagentSkills } from "./native-skill-delegation"
import type { V2SkillSnapshot } from "./native-skill-types"
import type { V2SessionMessage } from "./context-types"

const skill = { id: "native-id", name: "alias", path: "skill://native-id/SKILL.md", content: "unaccepted-catalog" }
const accepted: V2SkillSnapshot = {
  activationID: "host-activation",
  sessionID: "ses_child",
  agent: "atlas",
  source: { kind: "prompt", messageID: "child-prompt", selectionIndex: 0 },
  skill,
  arguments: "payload",
  revision: "accepted-revision",
  content: "accepted-expanded-payload",
  metadata: {},
}

test("delegation consumes host-admitted child text and stable activation IDs before native start", async () => {
  const fake = createFakePluginContext({
    skills: [skill],
    acceptSubagentSkills: async (input) =>
      input.admissionID === "prepared-admission" &&
      input.promptID === "child-prompt" &&
      input.skills[0]?.skill === skill.id &&
      input.skills[0]?.arguments === "payload"
        ? [accepted]
        : [],
  })
  const input = createPluginInput(fake.context, { tracker: createSessionTracker(), warn: () => {} })
  const result = await activateNativeSubagentSkills(input, {
    admissionID: "prepared-admission",
    promptID: "child-prompt",
    names: ["alias"],
    sessionID: "ses_child",
    agent: "atlas",
    arguments: "payload",
  })
  expect(result.text).toBe(accepted.content)
  expect(result.activationIDs).toEqual([accepted.activationID])
  expect(fake.permissionCalls).toEqual([])
  expect(fake.sessionCalls).toEqual([])
})

test.each([
  "native-denial",
  "incomplete",
  "wrong-session",
  "wrong-agent",
  "wrong-arguments",
  "wrong-index",
  "wrong-message",
])("delegation rejects %s receipts instead of falling back to local expansion", async (scenario) => {
  const denied = new Error("native permission denied")
  const fake = createFakePluginContext({
    skills: [skill],
    acceptSubagentSkills: async () => {
      if (scenario === "native-denial") throw denied
      if (scenario === "incomplete") return []
      return [
        {
          ...accepted,
          sessionID: scenario === "wrong-session" ? "ses_parent" : accepted.sessionID,
          agent: scenario === "wrong-agent" ? "sisyphus" : accepted.agent,
          arguments: scenario === "wrong-arguments" ? "changed" : accepted.arguments,
          source: {
            kind: "prompt",
            messageID: scenario === "wrong-message" ? "admission-default" : "child-prompt",
            selectionIndex: scenario === "wrong-index" ? 1 : 0,
          },
        },
      ]
    },
  })
  const input = createPluginInput(fake.context, { tracker: createSessionTracker(), warn: () => {} })
  const result = activateNativeSubagentSkills(input, {
    admissionID: "admission",
    promptID: "child-prompt",
    names: ["alias"],
    sessionID: "ses_child",
    agent: "atlas",
    arguments: "payload",
  })
  if (scenario === "native-denial") await expect(result).rejects.toBe(denied)
  else await expect(result).rejects.toThrow("receipt")
  expect(fake.permissionCalls).toEqual([])
})

test("command skill mentions keep their order while equivalent task names share native acceptance", async () => {
  const commandSkills = [
    { id: skill.id, arguments: "first", mention: { start: 0, end: 6, text: "/alias" } },
    { id: skill.id, arguments: "second", mention: { start: 8, end: 14, text: "/alias" } },
  ]
  const fake = createFakePluginContext({
    skills: [skill],
    acceptSubagentSkills: async (input) =>
      input.skills.map((selection, index) => ({
        ...accepted,
        activationID: `activation-${index}`,
        arguments: selection.arguments,
        content: `accepted-${selection.arguments}`,
        source: { kind: "prompt", messageID: "child-prompt", selectionIndex: index },
      })),
  })
  const input = createPluginInput(fake.context, { tracker: createSessionTracker(), warn: () => {} })
  const result = await activateNativeSubagentSkills(input, {
    admissionID: "admission",
    promptID: "child-prompt",
    names: ["alias", "native-id"],
    arguments: "first",
    commandSkills,
    sessionID: "ses_child",
    agent: "atlas",
  })
  expect(result.selections).toEqual(commandSkills)
  expect(result.activationIDs).toEqual(["activation-0", "activation-1"])
  expect(result.text).toBe("accepted-first\n\naccepted-second")
})

test.each([
  { scenario: "retained skill", expected: [] },
  { scenario: "retained and new skills", names: ["alias", "extra"], expected: ["extra"] },
  { scenario: "completed compaction", compacted: true, expected: [skill.id] },
  { scenario: "failed compaction", compactionFailed: true, expected: [] },
  { scenario: "changed content", changed: true, expected: [skill.id] },
  { scenario: "changed arguments", arguments: "different", expected: [skill.id] },
  { scenario: "unadmitted activation", unadmitted: true, expected: [skill.id] },
  { scenario: "attachment without text", withoutText: true, expected: [skill.id] },
  { scenario: "unreadable context", unreadable: true, expected: [skill.id] },
] as const)("selects only needed follow-up skills: $scenario", async (row) => {
  // given
  const time = { created: 1 }
  const sessionMessages: V2SessionMessage[] = [
    {
      type: "skill",
      id: "skill-message",
      time,
      agent: accepted.agent,
      name: skill.name,
      source: accepted.source,
      definition: skill,
      arguments: accepted.arguments,
      text: accepted.content,
    },
  ]
  if (!("unadmitted" in row)) {
    sessionMessages.push({
      type: "user",
      id: "child-prompt",
      time,
      text: "Initial task",
      skills: [
        { id: skill.id, arguments: accepted.arguments, ...("withoutText" in row ? {} : { text: accepted.content }) },
      ],
    })
  }
  if ("compacted" in row || "compactionFailed" in row) {
    sessionMessages.push({
      type: "compaction",
      id: "compaction",
      time,
      reason: "auto",
      status: "compacted" in row ? "completed" : "failed",
    })
  }
  const current = "changed" in row ? { ...skill, content: "updated catalog content" } : skill
  const extra = { id: "extra", name: "extra", path: "skill://extra/SKILL.md", content: "extra body" }
  const fake = createFakePluginContext({
    skills: [current, extra],
    sessionMessages,
    acceptSubagentSkills: async ({ promptID, skills }) =>
      skills.map((selection, index) => {
        const definition = selection.skill === current.id ? current : extra
        return {
          ...accepted,
          skill: definition,
          arguments: selection.arguments,
          content: definition.content,
          source: { kind: "prompt", messageID: promptID ?? "", selectionIndex: index },
        }
      }),
  })
  const context =
    "unreadable" in row
      ? {
          ...fake.context,
          session: {
            ...fake.context.session,
            context: async () => {
              throw new Error("context unavailable")
            },
          },
        }
      : fake.context
  const input = createPluginInput(context, { tracker: createSessionTracker(), warn: () => {} })

  // when
  const result = await activateNativeSubagentSkills(input, {
    admissionID: "follow-up-admission",
    promptID: "follow-up-prompt",
    names: row.names ?? ["alias"],
    sessionID: accepted.sessionID,
    agent: accepted.agent,
    arguments: "arguments" in row ? row.arguments : accepted.arguments,
    continuation: true,
  })

  // then
  expect(result.selections.map(({ id }) => id)).toEqual([...row.expected])
  expect(result.text).toBe(row.expected.map((id) => (id === current.id ? current.content : extra.content)).join("\n\n"))
})
