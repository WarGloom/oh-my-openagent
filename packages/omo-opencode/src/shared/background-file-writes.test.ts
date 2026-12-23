import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stallWritesTo } from "../testing/stalled-file.test-support"
import {
  appendFileInBackground,
  readFileAfterBackgroundWrites,
  removeFileInBackground,
  settleBackgroundFileWrites,
  writeFileInBackground,
} from "./background-file-writes"

describe("background file writes", () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "omo-background-writes-"))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it("creates the directory and keeps appended entries in call order", async () => {
    // given
    const filePath = join(directory, "missing", "log.jsonl")

    // when
    for (const entry of ["1\n", "2\n", "3\n"]) appendFileInBackground(filePath, entry)
    await settleBackgroundFileWrites({ filePath })

    // then
    expect(readFileSync(filePath, "utf-8")).toBe("1\n2\n3\n")
  })

  it("restarts the content when an entry is appended after a queued removal", async () => {
    // given
    const filePath = join(directory, "log.jsonl")
    writeFileInBackground(filePath, "old")

    // when
    removeFileInBackground(filePath)
    appendFileInBackground(filePath, "new")
    await settleBackgroundFileWrites({ filePath })

    // then
    expect(readFileSync(filePath, "utf-8")).toBe("new")
  })

  it("lets later changes through after a write fails", async () => {
    // given
    const filePath = join(directory, "state.json")
    mkdirSync(filePath)
    writeFileInBackground(filePath, "rejected")
    await settleBackgroundFileWrites({ filePath })
    rmSync(filePath, { recursive: true })

    // when
    writeFileInBackground(filePath, "accepted")
    await settleBackgroundFileWrites({ filePath })

    // then
    expect(readFileSync(filePath, "utf-8")).toBe("accepted")
  })

  it.skipIf(process.platform === "win32")("writes only the latest content queued behind a stalled write", async () => {
    // given
    const filePath = join(directory, "state.json")
    const stalled = stallWritesTo(filePath)
    writeFileInBackground(filePath, "first,")

    // when
    writeFileInBackground(filePath, "superseded,")
    writeFileInBackground(filePath, "latest")
    const written = await stalled.release(() => settleBackgroundFileWrites({ filePath }))

    // then
    expect(written).toBe("first,latest")
  })

  it.skipIf(process.platform === "win32")(
    "removes the file after a stalled write and reads it as gone meanwhile",
    async () => {
      // given
      const filePath = join(directory, "state.json")
      const stalled = stallWritesTo(filePath)
      writeFileInBackground(filePath, "state")
      expect(readFileAfterBackgroundWrites(filePath)).toBe("state")

      // when
      removeFileInBackground(filePath)
      const readWhileStalled = readFileAfterBackgroundWrites(filePath)
      await stalled.release(() => settleBackgroundFileWrites({ filePath }))

      // then
      expect(readWhileStalled).toBeNull()
      expect(existsSync(filePath)).toBe(false)
    },
  )

  it.skipIf(process.platform === "win32")("stops waiting for a write that does not finish", async () => {
    // given
    const filePath = join(directory, "state.json")
    const stalled = stallWritesTo(filePath)
    writeFileInBackground(filePath, "state")

    // when
    await settleBackgroundFileWrites({ filePath, timeoutMs: 1 })

    // then
    expect(readFileAfterBackgroundWrites(filePath)).toBe("state")
    await stalled.release(() => settleBackgroundFileWrites({ filePath }))
  })
})
