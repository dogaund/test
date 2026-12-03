import { createHash } from "node:crypto"
/** Preserve access checks at the route, then avoid resending unchanged payloads. */
export function conditionalJson(request: Request, value: unknown): Response {
  const text = JSON.stringify(value), etag = `"${createHash("sha1").update(text).digest("hex")}"`
  const headers = { etag, "cache-control": "private, no-cache", "content-type": "application/json; charset=utf-8" }
  if (request.headers.get("if-none-match")?.split(",").map((tag) => tag.trim()).includes(etag)) return new Response(null, { status: 304, headers })
  return new Response(text, { headers })
}
