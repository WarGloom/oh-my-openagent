import { closeSync, constants, openSync, readSync, rmSync } from "node:fs"

/**
 * Puts a FIFO without a reader at the path: the kernel holds every write to it, as a filesystem commit does, until
 * release() opens the reading end. release() returns everything that was written up to the end of `settle`.
 */
export function stallWritesTo(filePath: string): {
  readonly release: (settle: () => Promise<void>) => Promise<string>
} {
  rmSync(filePath, { force: true })
  const created = Bun.spawnSync(["mkfifo", filePath])
  if (!created.success) throw new Error(`mkfifo failed: ${created.stderr.toString()}`)

  return {
    release: async (settle) => {
      const reader = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        await settle()
        const buffer = Buffer.alloc(64 * 1024)
        return buffer.toString("utf-8", 0, readSync(reader, buffer))
      } finally {
        closeSync(reader)
      }
    },
  }
}
