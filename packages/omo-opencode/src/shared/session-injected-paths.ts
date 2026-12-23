import { join } from "node:path"

import { readFileAfterBackgroundWrites, removeFileInBackground, writeFileInBackground } from "./background-file-writes"

export interface InjectedPathsData {
  sessionID: string
  injectedPaths: string[]
  updatedAt: number
}

export function createInjectedPathsStorage(storageDir: string) {
  const getStoragePath = (sessionID: string): string => join(storageDir, `${sessionID}.json`)

  const loadInjectedPaths = (sessionID: string): Set<string> => {
    try {
      const content = readFileAfterBackgroundWrites(getStoragePath(sessionID))
      if (content === null) return new Set()
      const data: InjectedPathsData = JSON.parse(content)
      return new Set(data.injectedPaths)
    } catch (error) {
      if (error instanceof Error) {
        return new Set()
      }

      return new Set()
    }
  }

  const saveInjectedPaths = (sessionID: string, paths: Set<string>): void => {
    const data: InjectedPathsData = {
      sessionID,
      injectedPaths: [...paths],
      updatedAt: Date.now(),
    }

    writeFileInBackground(getStoragePath(sessionID), JSON.stringify(data, null, 2))
  }

  const clearInjectedPaths = (sessionID: string): void => {
    removeFileInBackground(getStoragePath(sessionID))
  }

  return {
    loadInjectedPaths,
    saveInjectedPaths,
    clearInjectedPaths,
  }
}
