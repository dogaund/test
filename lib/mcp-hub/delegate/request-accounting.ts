import type { CompleteOptions, WorkerLLMClient } from "./llm-client"
import type { WorkerCompletion } from "../protocol"

/* ARCH7 R8+ (в): класс объявлен рядом с ProviderError (llm-client.ts) — `extends`
 * импортированного значения вычисляется при загрузке модуля; здесь — реэкспорт. */
export { LocalQuotaWaitError } from "./llm-client"

export function accountAgentClient(client: WorkerLLMClient, hooks: {
  admit: (opts: CompleteOptions) => () => void
  usage: (result: WorkerCompletion, opts: CompleteOptions) => void
}): WorkerLLMClient {
  return {
    provider: client.provider,
    previewBody: client.previewBody?.bind(client),
    probe: (signal, prompt) => client.probe(signal, prompt),
    async complete(opts) {
      opts.signal?.throwIfAborted()
      const release = hooks.admit(opts)
      try {
        const result = await client.complete(opts)
        hooks.usage(result, opts)
        return result
      } finally { release() }
    },
  }
}
