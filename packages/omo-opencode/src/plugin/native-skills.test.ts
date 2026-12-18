import { describe, expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import {
  applySkillsEnableToNativeSkills,
  createNativeLoadedSkillsResolver,
  createNativeSkills,
  getPluginInputNativeSkills,
} from "./native-skills"
import { attachNativeSkillState } from "../v2/native-skill-state"
import type { PluginContext } from "./types"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("native skill accessor", () => {
  test("restores OMO metadata from a native-only declared skill source without republishing its content", async () => {
    const directory = mkdtempSync(join(tmpdir(), "native-skill-metadata-"))
    const location = join(directory, "SKILL.md")
    writeFileSync(
      location,
      "---\nname: external\nagent: atlas\nlicense: MIT\nmcp:\n  declared:\n    command: not-executed\n---\nbody",
    )
    const native = { name: "external", location, content: "host-content", description: "host-description" }
    try {
      const resolve = createNativeLoadedSkillsResolver({
        skills: [],
        directory,
        disabledSkills: new Set(),
        nativeSkills: { all: () => [native], get: () => native, dirs: () => [directory] },
      })
      const result = await resolve()
      expect(result[0]).toMatchObject({
        name: "external",
        license: "MIT",
        definition: { agent: "atlas", template: "host-content" },
        mcpConfig: { declared: { command: "not-executed" } },
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  test("uses PluginContext.skills when the host exposes it directly", () => {
    const directNativeSkills = {
      all() {
        return []
      },
      get() {
        return undefined
      },
      dirs() {
        return []
      },
    }
    const ctx = unsafeTestValue<PluginContext>({ skills: directNativeSkills })

    const result = getPluginInputNativeSkills(ctx)

    expect(result).toBe(directNativeSkills)
  })

  test("loads native skills through the v2 app.skills method on the generated client", async () => {
    const calls: unknown[] = []
    const generatedClient = {
      async get(options: unknown) {
        calls.push(options)
        return {
          data: [
            {
              name: "customize-opencode",
              description: "Customize OpenCode",
              location: "/opencode/customize-opencode.md",
              content: "# Customizing opencode",
            },
          ],
          request: new Request("http://localhost/skill"),
          response: new Response(null),
        }
      },
    }
    const nativeSkills = createNativeSkills({
      client: unsafeTestValue<PluginContext["client"]>({ _client: generatedClient }),
      directory: "/repo",
    })

    const result = await nativeSkills.all()

    expect(result).toEqual([
      {
        name: "customize-opencode",
        description: "Customize OpenCode",
        location: "/opencode/customize-opencode.md",
        content: "# Customizing opencode",
      },
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ url: "/skill", query: { directory: "/repo" } })
  })

  test("exposes availableFor from V2 experimental.skill.list when present and omits it when absent", async () => {
    // given a V2 plugin context with experimental.skill.list
    const calls: unknown[] = []
    const ctxWithFilter = unsafeTestValue<PluginContext>({})
    attachNativeSkillState(
      ctxWithFilter,
      unsafeTestValue({
        skill: { list: async () => ({ data: [] }) },
        experimental: {
          skill: {
            list: async (actor: unknown) => {
              calls.push(actor)
              return [{ id: "alpha", name: "Alpha", description: "A", path: "skill://alpha/SKILL.md", content: "body" }]
            },
          },
        },
      }),
    )

    // when getPluginInputNativeSkills reads the V2 state
    const withFilter = getPluginInputNativeSkills(ctxWithFilter)
    const filtered = await withFilter?.availableFor?.({ sessionID: "ses_1", agent: "explore" })

    // then availableFor delegates to experimental.skill.list and carries skill id
    expect(calls).toEqual([{ sessionID: "ses_1", agent: "explore" }])
    expect(filtered).toEqual([
      { id: "alpha", name: "Alpha", description: "A", location: "skill://alpha/SKILL.md", content: "body" },
    ])

    // given an older V2 plugin context without experimental.skill.list
    const ctxWithoutFilter = unsafeTestValue<PluginContext>({})
    attachNativeSkillState(
      ctxWithoutFilter,
      unsafeTestValue({
        skill: { list: async () => ({ data: [] }) },
        experimental: { skill: {} },
      }),
    )

    // when getPluginInputNativeSkills reads the older host state
    const withoutFilter = getPluginInputNativeSkills(ctxWithoutFilter)

    // then availableFor is undefined so callers detect absence safely
    expect(withoutFilter?.availableFor).toBeUndefined()
  })

  test("applySkillsEnableToNativeSkills preserves and filters availableFor", async () => {
    // given a nativeSkills adapter with availableFor and an enable allowlist
    const base = {
      all: async () => [
        { id: "alpha", name: "alpha", description: "A", location: "skill://alpha/SKILL.md", content: "A" },
        { id: "beta", name: "beta", description: "B", location: "skill://beta/SKILL.md", content: "B" },
      ],
      get: async () => undefined,
      dirs: () => [],
      availableFor: async () => [
        { id: "alpha", name: "alpha", description: "A", location: "skill://alpha/SKILL.md", content: "A" },
        { id: "beta", name: "beta", description: "B", location: "skill://beta/SKILL.md", content: "B" },
      ],
    }

    // when wrapped with skills.enable
    const wrapped = applySkillsEnableToNativeSkills(base, { enable: ["alpha"] })
    const result = await wrapped.availableFor?.({ agent: "explore" })

    // then availableFor remains available and keeps only enabled skills
    expect(result?.map((entry) => entry.name)).toEqual(["alpha"])
  })
})
