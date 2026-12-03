/**
 * ARCH7 этап 7.1 (§3.1): ЕДИНЫЙ провайдер скелета файла — кодовый индекс (SQLite).
 *
 * Прежде было два источника: Skeleton Guard брал оглавление из индекса, а
 * стадия `skeletons` компакции — regex-скелет либо (под методикой ast-skeleton)
 * тот же индекс. Методика дала +0 % в абляции c22, и два пути означали два
 * поведения одного механизма. Теперь оба потребителя берут скелет здесь;
 * regex-скелет физической компакции остаётся только запасным путём, когда
 * индекс выключен или не знает файл (язык без парсера).
 */
import { codeIndexFor, type CodeIndexToolSettings } from "../../code-index/service"

export interface SkeletonProvider {
  /** Skeleton Guard: оглавление файла выше порога строк; null — ниже порога, не индексируется или индекс выключен. */
  forGuard(absPath: string, thresholdLines: number): Promise<{ lineCount: number; outline: string } | null>
  /** Стадия `skeletons` компакции: синхронный скелет из индекса; null — индекс не знает файл. */
  forCompaction(filePath: string): string | null
}

export function skeletonProvider(projectDir: string, settings: () => CodeIndexToolSettings): SkeletonProvider {
  const service = () => codeIndexFor(projectDir, settings)
  return {
    forGuard: (absPath, thresholdLines) => service().outlineForSkeletonGuard(absPath, thresholdLines),
    forCompaction: filePath => {
      try { return service().getOutlineSync(filePath) } catch { return null }
    },
  }
}
