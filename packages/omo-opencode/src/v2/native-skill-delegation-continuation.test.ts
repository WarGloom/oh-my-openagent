import { afterEach, expect, it, spyOn } from "bun:test"
import { createDelegateTask } from "../tools/delegate-task/tools"
import * as ledger from "../tools/delegate-task/jev-routing-ledger"
import { activateNativeSubagentSkills } from "./native-skill-delegation"
import { cleanupNativeFixtures, cleanups, fixture } from "./native-subagent-jobs-test-fixture"

afterEach(cleanupNativeFixtures)

it("omits retained skills on implicit and explicit continuations and reloads them after compaction", async () => {
  // given
  const record = spyOn(ledger, "recordJevRouting").mockResolvedValue(undefined)
  cleanups.push(() => record.mockRestore())
  const skill = { id: "skill", name: "skill", path: "skill://skill/SKILL.md", content: "skill body" }
  const f = await fixture({
    activate: (task, input) => {
      if (!task.nativeAdmissionID || !task.nativePromptID || !task.sessionId) throw new Error("Missing prepared task")
      return activateNativeSubagentSkills(input, {
        admissionID: task.nativeAdmissionID,
        promptID: task.nativePromptID,
        names: task.skills ?? [],
        sessionID: task.sessionId,
        agent: task.agent,
        continuation: task.nativeContinued,
      })
    },
  })
  const catalog = await f.context.skill.transform((editor) => editor.add(skill))
  cleanups.push(catalog.dispose)
  const accept = spyOn(f.context.experimental.subagent, "acceptSkills").mockImplementation(
    async ({ promptID, skills }) =>
      skills.map((_, selectionIndex) => ({
        activationID: "activation-" + promptID,
        sessionID: "ses_child-1",
        agent: "worker",
        source: { kind: "prompt", messageID: promptID ?? "", selectionIndex },
        skill,
        revision: "first-revision",
        content: skill.content,
        metadata: {},
      })),
  )
  cleanups.push(() => accept.mockRestore())
  const started = f.nextStart()
  const task = await f.manager.launch({ ...f.launch("skill launch"), skills: [skill.name] })
  await started
  const settle = async () => {
    const completion = f.manager.waitForNativeTask(task.id, new AbortController().signal)
    f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
    await completion
  }
  await settle()
  const history = f.fake.sessionHistory(task.sessionId ?? "")
  const time = { created: 1 }
  const id = task.nativePromptID ?? ""
  history.push(
    {
      type: "skill",
      id: "activation-row",
      time,
      agent: task.agent,
      name: skill.name,
      definition: skill,
      source: { kind: "prompt", messageID: id, selectionIndex: 0 },
      text: skill.content,
    },
    { type: "user", id, time, text: "First request", skills: [{ id: skill.id, text: skill.content }] },
  )
  const tool = createDelegateTask({ manager: f.manager, client: f.input.client, directory: f.input.directory })
  const followUp = async (callID: string, load_skills: string[]) => {
    const started = f.nextStart()
    const context = {
      sessionID: "parent",
      messageID: "follow-up",
      agent: "parent-agent",
      callID,
      abort: new AbortController().signal,
      directory: f.input.directory,
      worktree: f.input.directory,
      ask: async () => {},
      metadata: async () => {},
    }
    const output = await tool.execute(
      { task_id: task.sessionId, prompt: callID, run_in_background: true, load_skills },
      context,
    )
    expect(output).toContain("Background Task ID:")
    await started
    await settle()
    return f.prompts.at(-1)?.skills
  }

  // when / then
  expect(await followUp("implicit", [])).toEqual([])
  expect(await followUp("explicit", [skill.name])).toEqual([])
  history.push({ type: "compaction", id: "compacted", time, reason: "auto", status: "completed" })
  expect(await followUp("after-compaction", [])).toEqual([{ id: skill.id }])
})
