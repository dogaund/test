/**
 * Token cost estimation for what the hub exposes to the AI model.
 *
 * The estimate mirrors exactly what tools/list serializes per tool:
 * { name, description, inputSchema }. Real tokenizers (cl100k/o200k) average
 * ~4 characters per token on English text and JSON — good enough to compare
 * checkboxes against each other and to see totals within ~10% accuracy.
 */

import { estimateTextTokens } from "./agent/token-estimate"

export function estimateTokens(text: string): number {
  return estimateTextTokens(text)
}

/**
 * Tokens one tool adds to the model's context on every tools/list —
 * computed from the EFFECTIVE description and schema (after compact
 * mode / overrides), i.e. what the endpoint actually sends.
 */
export function estimateToolTokens(
  prefixedName: string,
  description: string,
  inputSchema: Record<string, unknown>,
): number {
  const payload = JSON.stringify({ name: prefixedName, description, inputSchema })
  return estimateTokens(payload)
}

/** UI severity buckets so heavy tools stand out at a glance. */
export type TokenWeight = "light" | "medium" | "heavy"

export function tokenWeight(tokens: number): TokenWeight {
  if (tokens >= 400) return "heavy"
  if (tokens >= 150) return "medium"
  return "light"
}
