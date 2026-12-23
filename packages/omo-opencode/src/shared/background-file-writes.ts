import { readFileSync } from "node:fs"
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

import { log } from "./logger"

const SETTLE_TIMEOUT_MS = 5_000

type FileChange =
  | { readonly kind: "replace"; readonly content: string }
  | { readonly kind: "append"; readonly content: string }
  | { readonly kind: "remove" }

/** The change on its way to disk, plus everything requested since, folded into one change. */
type FileQueue = { running: FileChange; next: FileChange | undefined; drained: Promise<void> }

const queues = new Map<string, FileQueue>()

/** Replaces the file without blocking the event loop. Changes of one file land in call order; the latest content wins. */
export function writeFileInBackground(filePath: string, content: string): void {
  enqueue(filePath, { kind: "replace", content })
}

export function appendFileInBackground(filePath: string, content: string): void {
  enqueue(filePath, { kind: "append", content })
}

export function removeFileInBackground(filePath: string): void {
  enqueue(filePath, { kind: "remove" })
}

/** Reads a file that is only replaced or removed as this process last left it, also while that change is queued. */
export function readFileAfterBackgroundWrites(filePath: string): string | null {
  const queue = queues.get(filePath)
  const latest = queue?.next ?? queue?.running
  if (latest?.kind === "replace") return latest.content
  if (latest?.kind === "remove") return null
  try {
    return readFileSync(filePath, "utf-8")
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null
    throw error
  }
}

/** Waits until the queued changes (of one file, or of all files) are on disk, but never longer than the timeout. */
export async function settleBackgroundFileWrites(
  options: { readonly filePath?: string; readonly timeoutMs?: number } = {},
): Promise<void> {
  const { filePath, timeoutMs = SETTLE_TIMEOUT_MS } = options
  const pending = [...queues].filter(([path]) => filePath === undefined || path === filePath)
  if (pending.length === 0) return

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs)
  })
  const outcome = await Promise.race([Promise.all(pending.map(([, queue]) => queue.drained)), timedOut])
  clearTimeout(timer)
  if (outcome === "timeout") {
    log("[background-file-writes] Writes still pending after timeout", {
      files: pending.map(([path]) => path).filter((path) => queues.has(path)),
      timeoutMs,
    })
  }
}

function enqueue(filePath: string, change: FileChange): void {
  const queue = queues.get(filePath)
  if (queue) {
    queue.next = queue.next ? fold(queue.next, change) : change
    return
  }
  const started: FileQueue = { running: change, next: undefined, drained: Promise.resolve() }
  queues.set(filePath, started)
  started.drained = drain(filePath, started)
}

function fold(earlier: FileChange, later: FileChange): FileChange {
  if (later.kind !== "append") return later
  if (earlier.kind === "remove") return { kind: "replace", content: later.content }
  return { kind: earlier.kind, content: earlier.content + later.content }
}

async function drain(filePath: string, queue: FileQueue): Promise<void> {
  while (true) {
    try {
      await apply(filePath, queue.running)
    } catch (error) {
      log("[background-file-writes] Write failed", { filePath, kind: queue.running.kind, error: String(error) })
    }
    // No await between this check and the delete, so a change cannot join a queue that has stopped draining.
    if (!queue.next) break
    queue.running = queue.next
    queue.next = undefined
  }
  queues.delete(filePath)
}

async function apply(filePath: string, change: FileChange): Promise<void> {
  if (change.kind === "remove") return rm(filePath, { force: true })
  const write = change.kind === "append" ? appendFile : writeFile
  try {
    await write(filePath, change.content)
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
    await mkdir(dirname(filePath), { recursive: true })
    await write(filePath, change.content)
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}
