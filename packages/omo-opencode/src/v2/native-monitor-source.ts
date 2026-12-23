import { setTimeout as delay } from "node:timers/promises"
import type { DurableMonitorSource } from "../features/monitor/durable-host"
import type { ExitResult } from "../features/monitor/process"
import { log } from "../shared/logger"
import type { V2ShellCommands, V2ShellInfo } from "./context-types"

const POLL_INTERVAL_MS = 500
const PAGE_BYTES = 256 * 1024
// The same output has to split the same way on every replay, so a chunk ends at a line break or at a fixed length.
const CHUNK_LENGTH = 64 * 1024

const LOST: ExitResult = { code: null, signal: null, terminationReason: "lost" }

export function isShellNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "Shell.NotFoundError"
}

function exitResult(info: V2ShellInfo, maxRuntimeMs: number): ExitResult {
  switch (info.status) {
    case "timeout":
      return { code: null, signal: "SIGALRM", terminationReason: "timeout", maxRuntimeMs }
    case "exited":
      return { code: info.exit ?? null, signal: info.signal ?? null }
    case "killed":
    case "running":
      return LOST
  }
}

function splitChunks(text: string): { readonly chunks: string[]; readonly rest: string } {
  const chunks: string[] = []
  let start = 0
  for (;;) {
    const lineBreak = text.indexOf("\n", start)
    const end = lineBreak === -1 || lineBreak - start >= CHUNK_LENGTH ? start + CHUNK_LENGTH : lineBreak + 1
    if (end > text.length) return { chunks, rest: text.slice(start) }
    chunks.push(text.slice(start, end))
    start = end
  }
}

async function* readOutput(
  shell: V2ShellCommands,
  id: string,
  maxRuntimeMs: number,
  signal: AbortSignal,
): AsyncGenerator<string, ExitResult | undefined> {
  let cursor = 0
  let rest = ""
  let failed = false
  while (!signal.aborted) {
    try {
      // The status first: output that is read after the command ended is complete.
      const { data: info } = await shell.get({ id }, { signal })
      const { data: page } = await shell.output({ id, cursor, limit: PAGE_BYTES }, { signal })
      failed = false
      cursor = page.cursor
      const split = splitChunks(rest + page.output)
      rest = split.rest
      yield* split.chunks
      if (page.output !== "" && page.cursor < page.size) continue
      if (info.status !== "running") {
        if (rest !== "") yield rest
        return exitResult(info, maxRuntimeMs)
      }
    } catch (error) {
      if (signal.aborted) return undefined
      if (isShellNotFound(error)) return LOST
      if (!failed) log("[v2] Failed to read monitor output; retrying", { shellID: id, error: String(error) })
      failed = true
    }
    await delay(POLL_INTERVAL_MS, undefined, { signal, ref: false }).catch(() => {})
  }
  return undefined
}

/** Follows a host shell command. The host merges stderr into stdout, so `stderr` is empty. */
export function followShell(shell: V2ShellCommands, id: string, maxRuntimeMs: number): DurableMonitorSource {
  const detached = new AbortController()
  const exited = Promise.withResolvers<ExitResult>()
  const output = readOutput(shell, id, maxRuntimeMs, detached.signal)
  const encoder = new TextEncoder()
  return {
    exited: exited.promise,
    // Pulled only by a waiting reader: every line is processed before the exit is reported.
    stdout: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await output.next()
          if (detached.signal.aborted) return
          if (!next.done) return controller.enqueue(encoder.encode(next.value))
          controller.close()
          if (next.value) exited.resolve(next.value)
        },
        cancel: () => detached.abort(),
      },
      { highWaterMark: 0 },
    ),
    stderr: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
    detach: () => detached.abort(),
  }
}
