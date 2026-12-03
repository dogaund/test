import { validateRequestImages } from "@/lib/mcp-hub/agent/request-image-server"
import { readRequests, readRequest } from "@/lib/mcp-hub/agent/request-journal"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { sanitizeAttachments } from "@/lib/mcp-hub/agent/attachments"
import type { NextRequest } from "next/server"
import { applyRequestEdits } from "@/lib/mcp-hub/agent/request-preview"
import { measureRequestBlocks } from "@/lib/mcp-hub/agent/request-metrics"
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(req); if (denied) return denied
  const { id } = await params
  try {
    const body = await req.json()
    if (body.reviewId && body.selection) {
      const svc = agentSession(), selected = svc.previewRequestReview(id, body.reviewId, body.selection)
      if (body.inspect) return Response.json({providerBody:selected.providerBody}, {headers:{"Cache-Control":"no-store"}})
      if (selected.messages.some(m=>m.images?.length)) await validateRequestImages(selected.messages)
      svc.acceptRequestReview(id, body.reviewId, body.selection)
      return Response.json({ok:true}, {headers:{"Cache-Control":"no-store"}})
    }
    if (typeof body.text !== "string") throw new Error("Ожидается текст")
    const svc = agentSession()
    if (body.metricsOnly === true) {
      const live = svc.getLiveRequestMetrics(id)
      if (live) return Response.json(live, { headers: { "Cache-Control": "no-store" } })
      const prepared = svc.prepareRequest(id, body.text.trim(), sanitizeAttachments(id, body.attachments), body.planMode, true)
      return Response.json({ ...measureRequestBlocks(prepared.blocks), contextTokens: prepared.contextTokens, maxOutputTokens: prepared.maxOutputTokens }, { headers: { "Cache-Control": "no-store" } })
    }
    if(body.prepareSummary === true) {
      await svc.prepareSummary(id,body.text.trim(),sanitizeAttachments(id,body.attachments),body.planMode,body.selection,req.signal,body.regenerateId)
      return Response.json({ok:true},{headers:{"Cache-Control":"no-store"}})
    }
    const prepared = svc.prepareRequest(id, body.text.trim(), sanitizeAttachments(id, body.attachments), body.planMode)
    const selected = body.selection ? svc.validateRequest(id, body.text.trim(), sanitizeAttachments(id, body.attachments), body.planMode, body.selection, true) : {...applyRequestEdits(prepared.messages, prepared.tools, prepared.blocks, []), maxOutputTokens: prepared.maxOutputTokens}
    const providerBody = svc.serializeRequest(id, selected)
    if (body.persistExclusions === true && 'blocks' in selected) svc.saveRequestExclusions(id, selected.blocks, body.resetExclusions === true)
    // A selected request returns only the wire body; do not duplicate image payloads.
    return Response.json(body.selection ? {revision: prepared.revision, updates: "blocks" in selected ? selected.blocks.filter(b=>{const edit=body.selection.edits.find((e: {id:string})=>e.id===b.id);return edit&&(edit.content!==b.content||edit.enabled!==b.enabled)}) : [], providerBody: body.includeBody ? providerBody : undefined, wireBytes: providerBody ? Buffer.byteLength(JSON.stringify(providerBody)) : null} : {revision: prepared.revision, blocks: prepared.blocks, economy:prepared.economy, model: prepared.model, reasoningEffort: prepared.reasoningEffort, contextTokens: prepared.contextTokens, maxOutputTokens: prepared.maxOutputTokens, ignored: prepared.ignored, ignoredRecords: prepared.ignoredRecords}, {headers: {"Cache-Control": "no-store"}})
  } catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 }) }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(req); if (denied) return denied
  const { id } = await params
  try {
    if (req.nextUrl.searchParams.has("pending")) {
      const review = agentSession().getRequestReview(id)
      if (!req.nextUrl.searchParams.has("full")) return Response.json({reviewId:review?.id ?? null}, {headers:{"Cache-Control":"no-store"}})
      return Response.json({review:review?.id === req.nextUrl.searchParams.get("reviewId") ? review : null}, {headers:{"Cache-Control":"no-store"}})
    }
    const request = req.nextUrl.searchParams.get("request")
    return Response.json(request ? {request: readRequest(id, request)} : { requests: readRequests(id) }, { headers: { "Cache-Control": "no-store" } })
  } catch { return Response.json({error: "Запись не найдена"}, {status:404}) }
}
