import type { AgentMessage } from "@/lib/mcp-hub/agent/types"
import type { StreamPart } from "./use-agent-chat"

/** Display projection only: original indices remain valid for editing and deletion. */
export interface CompactedHistorySummary { id: string; content: string; indices: number[] }

export function chatTranscript(messages: readonly AgentMessage[], parts: readonly StreamPart[], options: { active: boolean; hasNewer?: boolean; start?: number; compactions?: readonly CompactedHistorySummary[] }) {
  const summaries=[...(options.compactions??[])].sort((a,b)=>(a.indices[0]??Infinity)-(b.indices[0]??Infinity))
  const hidden=new Set(summaries.flatMap(summary=>summary.indices))
  const start=options.start??0
  const history: Array<{ msg: Exclude<AgentMessage, { role: "system-note" }>; origIndex: number }> = []
  let lastUser = -1
  messages.forEach((msg, origIndex) => {
    if (msg.role === "user") lastUser = origIndex
    if (!hidden.has(start+origIndex) && msg.role !== "system-note") history.push({ msg, origIndex })
  })
  const stream: Array<{ part: Exclude<StreamPart, { kind: "note" }>; origIndex: number }> = []
  const liveNotes: Array<{ text: string; key: string }> = []
  parts.forEach((part, origIndex) => {
    if (part.kind === "note") liveNotes.push({ text: part.text, key: `live-${origIndex}` })
    else stream.push({ part, origIndex })
  })
  const savedNotes = messages.flatMap((msg, index) => msg.role === "system-note" && index > lastUser ? [{ text: msg.text, key: `saved-${index}-${msg.at}` }] : [])
  // The live buffer already contains the current run's notes; showing the
  // periodically refreshed stored copy as well would duplicate them.
  const notes = options.hasNewer ? [] : options.active && liveNotes.length ? liveNotes : savedNotes
  return { summaries, history, stream, notes }
}
