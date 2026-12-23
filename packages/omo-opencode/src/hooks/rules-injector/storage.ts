import { join } from "node:path"
import {
  readFileAfterBackgroundWrites,
  removeFileInBackground,
  writeFileInBackground,
} from "../../shared/background-file-writes"
import { RULES_INJECTOR_STORAGE } from "./constants"
import type { InjectedRulesData } from "./types"

function getStoragePath(sessionID: string): string {
  return join(RULES_INJECTOR_STORAGE, `${sessionID}.json`)
}

export function loadInjectedRules(sessionID: string): {
  contentHashes: Set<string>
  realPaths: Set<string>
} {
  try {
    const content = readFileAfterBackgroundWrites(getStoragePath(sessionID))
    if (content === null) return { contentHashes: new Set(), realPaths: new Set() }
    const data: InjectedRulesData = JSON.parse(content)
    return {
      contentHashes: new Set(data.injectedHashes),
      realPaths: new Set(data.injectedRealPaths ?? []),
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }
    return { contentHashes: new Set(), realPaths: new Set() }
  }
}

export function saveInjectedRules(
  sessionID: string,
  data: { contentHashes: Set<string>; realPaths: Set<string> },
): void {
  const storageData: InjectedRulesData = {
    sessionID,
    injectedHashes: [...data.contentHashes],
    injectedRealPaths: [...data.realPaths],
    updatedAt: Date.now(),
  }

  writeFileInBackground(getStoragePath(sessionID), JSON.stringify(storageData, null, 2))
}

export function clearInjectedRules(sessionID: string): void {
  removeFileInBackground(getStoragePath(sessionID))
}
