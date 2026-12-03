import { describe, expect, it } from "vitest"
import { chatTranscript } from "@/components/agent/chat-transcript"
import type { AgentMessage } from "@/lib/mcp-hub/agent/types"
import type { StreamPart } from "@/components/agent/use-agent-chat"

const user = (text: string): AgentMessage => ({ role: "user", text, at: 1 })
const assistant = (text: string): AgentMessage => ({ role: "assistant", text, at: 2 })
const note = (text: string): AgentMessage => ({ role: "system-note", text, at: 3 })

describe("keep-tail compaction display", () => {
  const summary={id:"summary-1",content:"Цель: сохранить требования, решения и проверки.",indices:[0,1]}
  it("replaces compacted messages with a summary, preserving exact tail and original action indices", () => {
    const input=[user("old request"),assistant("old answer"),user("literal tail\nwith spacing  "),assistant("tail answer")]
    const before=JSON.stringify(input)
    const result=chatTranscript(input,[],{active:false,compactions:[summary]})
    expect(result.summaries).toEqual([summary])
    expect(result.history.map(item=>item.msg)).toEqual(input.slice(2))
    expect(result.history.map(item=>item.origIndex)).toEqual([2,3])
    expect(JSON.stringify(input)).toBe(before)
  })
  it("shows the summary on the latest page even when all its sources are on older pages", () => {
    const tail=[user("latest request"),assistant("latest answer")]
    const result=chatTranscript(tail,[],{active:false,start:100,compactions:[summary]})
    expect(result.summaries).toEqual([summary])
    expect(result.history.map(item=>item.msg)).toEqual(tail)
  })
  it("keeps summaries visible when their first source is a non-rendered service note", () => {
    const result=chatTranscript([note("old note"),user("old question"),user("tail")],[],{active:false,compactions:[summary]})
    expect(result.summaries).toEqual([summary])
    expect(result.history.map(item=>item.origIndex)).toEqual([2])
  })
  it("uses absolute page indices and restores the originals when compaction is removed", () => {
    const input=[user("old"),assistant("answer"),user("tail")]
    const compacted={...summary,indices:[50,51]}
    expect(chatTranscript(input,[],{active:false,start:50,compactions:[compacted]}).history.map(item=>item.origIndex)).toEqual([2])
    expect(chatTranscript(input,[],{active:false,start:50}).history.map(item=>item.msg)).toEqual(input)
  })
  it("orders multiple summaries chronologically above remaining history", () => {
    const later={...summary,id:"later",indices:[20,21]}
    expect(chatTranscript([user("tail")],[],{active:false,start:30,compactions:[later,summary]}).summaries.map(item=>item.id)).toEqual([summary.id,later.id])
  })
})

describe("latest-turn service notes", () => {
  it("hides previous turn errors and preserves original edit/delete indices", () => {
    const input = [user("first"), note("old switch"), note("old failure"), user("second"), note("current failure")]
    const original = JSON.stringify(input)
    const result = chatTranscript(input, [], { active: false })
    expect(result.history).toEqual([{ msg: input[0], origIndex: 0 }, { msg: input[3], origIndex: 3 }])
    expect(result.notes.map(item => item.text)).toEqual(["current failure"])
    expect(JSON.stringify(input)).toBe(original)
  })
  it("removes old notices immediately when a new user message is appended", () => {
    const result = chatTranscript([user("first"), note("previous error"), user("next")], [], { active: true })
    expect(result.notes).toEqual([])
  })
  it("keeps the latest turn's notices outside the assistant and its tool records", () => {
    const answer: AgentMessage = { role: "assistant", text: "done", at: 4, toolCalls: [{ callId: "c", name: "read", args: "{}", result: "ok", isError: false, durationMs: 1 }] }
    const result = chatTranscript([user("task"), note("switch"), answer, note("complete")], [], { active: false })
    expect(result.history.map(item => item.msg.role)).toEqual(["user", "assistant"])
    expect(result.history[1].msg).toBe(answer)
    expect(result.notes.map(item => item.text)).toEqual(["switch", "complete"])
  })
  it("does not duplicate persisted notices during a live run and keeps tool/question controls", () => {
    const parts: StreamPart[] = [{ kind: "note", text: "switch" }, { kind: "text", text: "answer" }, { kind: "question", callId: "q", question: "continue?", options: ["yes"] }, { kind: "note", text: "waiting" }]
    const result = chatTranscript([user("task"), note("switch")], parts, { active: true })
    expect(result.notes.map(item => item.text)).toEqual(["switch", "waiting"])
    expect(result.stream.map(item => [item.part.kind, item.origIndex])).toEqual([["text", 1], ["question", 2]])
  })
  it("restores current notices from storage when the live buffer is empty after reconnect", () => {
    const result = chatTranscript([user("task"), note("waiting for quota")], [], { active: true })
    expect(result.notes.map(item => item.text)).toEqual(["waiting for quota"])
  })
  it("uses stored notices after completion instead of a leftover live buffer", () => {
    const result = chatTranscript([user("task"), assistant("answer"), note("finished")], [{ kind: "note", text: "old live status" }], { active: false })
    expect(result.notes.map(item => item.text)).toEqual(["finished"])
  })
  it("does not expose old service notes on an earlier history page", () => {
    const result = chatTranscript([user("old task"), note("old error"), assistant("old answer")], [], { active: false, hasNewer: true })
    expect(result.notes).toEqual([]); expect(result.history).toHaveLength(2)
  })
  it("keeps latest-page notes when a long turn's user message is on the previous page", () => {
    expect(chatTranscript([note("latest warning"), assistant("answer")], [], { active: false }).notes.map(item => item.text)).toEqual(["latest warning"])
  })
  it("keeps confirmations, answers, plans and questions in their original positions", () => {
    const input: AgentMessage[] = [user("task"), note("status"), { role: "confirm-request", callId: "c", toolName: "write", args: "{}", at: 2 }, { role: "confirm-answer", callId: "c", approved: true, at: 3 }, { role: "plan", text: "plan", at: 4 }]
    const result = chatTranscript(input, [], { active: false })
    expect(result.history.map(item => item.origIndex)).toEqual([0, 2, 3, 4])
    expect(result.notes.map(item => item.text)).toEqual(["status"])
  })
})
