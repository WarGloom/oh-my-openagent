import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"

import { atomicWrite } from "@oh-my-opencode/team-core/team-state-store/locks"
import { STALE_MS } from "./constants"
import { canonicalProjectDir, mirrorFilePath } from "./mirror-path"
import { parseSnapshot } from "./snapshot-schema"
import type { TuiRuntimeSnapshot } from "./snapshot-schema"

export async function writeMirror(projectDir: string, snapshot: TuiRuntimeSnapshot): Promise<void> {
  const filePath = mirrorFilePath(projectDir)
  const content = JSON.stringify(snapshot)

  await mkdir(dirname(filePath), { recursive: true })
  await atomicWrite(filePath, content, { mode: 0o600 })
}

export function readMirror(projectDir: string): TuiRuntimeSnapshot | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(mirrorFilePath(projectDir), "utf-8"))
  } catch (error) {
    if (error instanceof Error) {
      return null
    }
    throw error
  }

  const snapshot = parseSnapshot(raw)
  if (snapshot === null) {
    return null
  }
  if (canonicalProjectDir(snapshot.projectDir) !== canonicalProjectDir(projectDir)) {
    return null
  }
  if (Date.now() - snapshot.updatedAt > STALE_MS) {
    return null
  }
  return snapshot
}
