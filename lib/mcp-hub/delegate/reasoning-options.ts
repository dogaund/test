import type { ReasoningOption } from "./models-registry"

/** Validate against this provider/model's catalogue, never a universal list. */
export function supportsReasoningEffort(value: unknown, options?: ReasoningOption[]): value is string | number {
  return options?.some((option) => {
    if (option.type === "effort") return typeof value === "string" && option.values.includes(value)
    if (option.type === "toggle") return value === "on" || value === "off"
    return typeof value === "number" && Number.isInteger(value) && value > 0 &&
      value >= (option.min ?? 1) && value <= (option.max ?? Number.MAX_SAFE_INTEGER)
  }) ?? false
}
