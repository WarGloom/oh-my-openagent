export function parseContinuationControl(text: string): "stop" | "resume" | "start" | "pause" | "interrupt" | "continue" | undefined {
  const normalized = text.trim().toLowerCase()
  if (normalized === "/stop-continuation") return "stop"
  if (normalized === "/resume-continuation") return "resume"
  if (/^\/ulw-execute(?:[ \t]+[^\r\n]+)?$/.test(normalized) && !normalized.endsWith("?")) return "start"
  if (/^(?:stop|pause|pause for now|пауза|приостановись|подожди|погоди|пока остановись|пока не продолжай)[.!]?$/.test(normalized)) return "pause"
  if (!normalized.includes("?") && /^(?:stop|pause)(?:[.!]\s|[ \t]+and[ \t]+)\s*\S/.test(normalized)) return "interrupt"
  if (/^(?:continue|please continue|продолжай|продолжай, пожалуйста)[.!]?$/.test(normalized)) return "continue"
  return undefined
}
