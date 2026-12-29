export type MonitorId = string

export type MonitorMode = "idle" | "live_safe"
export type MonitorStatus = "starting" | "running" | "exited" | "stopped" | "failed"
export type OutputStreamType = "stdout" | "stderr"

export interface MonitorCounters {
  totalLines: number
  matchedLines: number
  unmatchedLines: number
  droppedMatched: number
  droppedUnmatched: number
  bytesDropped: number
  lastSequence: number
}

export interface OutputLine {
  stream: OutputStreamType
  seq: number
  text: string
  capturedAt?: number
  truncated?: boolean
}

export interface OutputBatch {
  monitorId: MonitorId
  batchSeq: number
  lines: OutputLine[]
  stillRunning: boolean
  readonly patternMatched?: true
  /** Suppresses assistant wake for a terminal flush when the host already delivers the exit notice. */
  readonly suppressReply?: true
}

export interface MonitorRecord {
  id: MonitorId
  command: string
  label: string
  mode: MonitorMode
  parentSessionId: string
  startedAt: Date
  status: MonitorStatus
  exitCode?: number
  signal?: string
  /** `lost`: the process is gone and its exit status is unknown. */
  terminationReason?: "timeout" | "lost"
  maxRuntimeMs?: number
  counters: MonitorCounters
}

export interface MonitorManager {
  /** Resolves when the monitors that an earlier server or plugin instance started are listed again. */
  whenLoaded?(): Promise<void>
  usesNativeShellPermission?(sessionId: string): Promise<boolean>
  onVisibleChange(listener: (sessionID: string) => void): () => void
  start(opts: MonitorStartOpts): Promise<MonitorRecord>
  stop(id: MonitorId, options?: { readonly toolContext?: unknown }): Promise<void>
  list(sessionId: string): MonitorRecord[]
  get(id: MonitorId): MonitorRecord | undefined
  getOutput(id: MonitorId, opts: MonitorOutputQuery, ownerSessionId?: string): MonitorOutputResult
  stopSessionMonitors(sessionId: string): Promise<void>
  handleEvent(event: MonitorManagerEvent): void
  shutdown(): Promise<void>
}

export interface MonitorStartOpts {
  command: string
  label?: string
  mode?: MonitorMode
  matchPattern?: string
  parentSessionId: string
  parentMessageId?: string
  toolContext?: unknown
}

export interface MonitorOutputQuery {
  stream?: "matched" | "unmatched" | "all"
  since_sequence?: number
  limit?: number
}

export interface MonitorOutputResult {
  lines: OutputLine[]
  counters: MonitorCounters
  readonly status?: MonitorStatus
  readonly exitCode?: number
  readonly signal?: string
  readonly terminationReason?: MonitorRecord["terminationReason"]
  readonly maxRuntimeMs?: number
}

export type MonitorManagerEvent =
  { type: "session.idle"; sessionId: string } | { type: "session.deleted"; sessionId: string }

export interface MonitorStartArgs {
  command: string
  label?: string
  mode?: MonitorMode
  match_pattern?: string
}

export interface MonitorOutputArgs {
  monitor_id: string
  stream?: "matched" | "unmatched" | "all"
  since_sequence?: number
  limit?: number
}
