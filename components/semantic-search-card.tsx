"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { Brain, ChevronDown } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { SEMANTIC_STATE_LABELS } from "@/components/usage-stats"

/**
 * Галочка уровня 2 каскадного поиска (семантика Model2Vec).
 *
 * Выключение выгружает модель из памяти процесса и убирает уровень 2 из лестницы —
 * поиск остаётся на точном имени и BM25. Замер на живом хабе: RSS падает с 2661 до
 * 2175 МБ, то есть освобождается около 490 МБ (изолированный замер давал ~950 МБ
 * вместе с рантаймом onnx, который в общем процессе уже загружен).
 *
 * Включение загружает веса ЗАНОВО с диска: они лежат в `.cache/transformers`
 * (489 МБ), повторной скачки из сети нет — оффлайн-загрузка проверена.
 */
function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 МБ"
  const mb = bytes / 1024 / 1024
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${Math.round(mb)} МБ`
}

export function SemanticSearchCard({
  state,
  keepModelOnDisk,
  diskBytes,
  onChange,
  onKeepModelOnDiskChange,
}: {
  state: string
  keepModelOnDisk: boolean
  diskBytes: number
  onChange: (enabled: boolean) => Promise<void>
  onKeepModelOnDiskChange: (keep: boolean) => Promise<void>
}) {
  const enabled = state !== "disabled"
  const [busy, setBusy] = useState(false)
  // Желаемое состояние показываем сразу: снапшот приходит опросом раз в 5 с, и
  // без этого галочка на секунду отскакивала бы в прежнее положение.
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const shown = optimistic ?? enabled
  const [keepBusy, setKeepBusy] = useState(false)
  const [keepOptimistic, setKeepOptimistic] = useState<boolean | null>(null)
  const keepShown = keepOptimistic ?? keepModelOnDisk
  // Пояснения свёрнуты по умолчанию — карточка настроек должна быть компактной.
  const [openDetails, setOpenDetails] = useState(false)

  async function toggle(next: boolean) {
    setBusy(true)
    setOptimistic(next)
    try {
      await onChange(next)
    } catch {
      setOptimistic(null) // не сохранилось — возвращаем фактическое состояние
    } finally {
      setBusy(false)
    }
  }

  async function toggleKeep(next: boolean) {
    setKeepBusy(true)
    setKeepOptimistic(next)
    try {
      await onKeepModelOnDiskChange(next)
    } catch {
      setKeepOptimistic(null)
    } finally {
      setKeepBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Brain className="size-4 text-muted-foreground" aria-hidden="true" />
          Семантический поиск инструментов MCP агентом
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Управление стоит первым: галочка — главное действие карточки, а описание
            лестницы длинное, и внизу переключатель приходилось искать прокруткой. */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="semantic-enabled" className="cursor-pointer text-sm font-normal">
              Уровень 2 (Model2Vec)
            </Label><HelpTip label="Пояснение к настройке">
            Выключение освобождает около 490 МБ ОЗУ, а лестница укорачивается до L0 и L1 — на
            перефразированных запросах агент начнёт промахиваться. Включение загружает модель с
            диска (~1,3 с), повторной скачки из сети нет.
          </HelpTip></div>
            <Switch
              id="semantic-enabled"
              checked={shown}
              disabled={busy}
              onCheckedChange={toggle}
              
            />
          </div>
          
          <p className="text-xs text-muted-foreground">
            Состояние модели:{" "}
            <span className="text-foreground">{SEMANTIC_STATE_LABELS[state] ?? state}</span>
            {" · на диске: "}
            <span className="text-foreground">{formatBytes(diskBytes)}</span>
          </p>
        </div>

        {/* Вторая галочка живёт рядом с первой, но управляет ДИСКОМ, а не ОЗУ:
            выключенная семантика освобождала память, а model.onnx продолжал
            занимать ~507 МБ в .cache/transformers. */}
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="semantic-keep-disk" className="cursor-pointer text-sm font-normal">
              Хранить модель на диске при отключении
            </Label><HelpTip label="Пояснение к настройке">
            По умолчанию выключено: как только уровень 2 отключается, веса модели удаляются из{" "}
            <span className="font-mono">.cache/transformers</span> и освобождается около 507 МБ.
            Включите, если диск не жалко, а повторное включение семантики должно стартовать с диска
            за ~1,3 с вместо повторной скачки из сети.
          </HelpTip></div>
            <Switch
              id="semantic-keep-disk"
              checked={keepShown}
              disabled={keepBusy}
              onCheckedChange={toggleKeep}
              
            />
          </div>
          
        </div>

        {/* Пояснения занимали пол-экрана, поэтому спрятаны за ссылкой: галочка и
            состояние модели остаются видны всегда, теория — по запросу. */}
        <Collapsible open={openDetails} onOpenChange={setOpenDetails}>
          <CollapsibleTrigger className="flex w-fit items-center gap-1 text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground">
            {openDetails ? "Свернуть" : "Подробнее"}
            <ChevronDown
              className={`size-3 transition-transform ${openDetails ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-4 pt-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Модель редко помнит точные имена инструментов: просит{" "}
          <span className="font-mono text-foreground">screenshot</span> вместо{" "}
          <span className="font-mono text-foreground">browser__take_screenshot</span>, путает
          сервер-префикс или описывает задачу своими словами. Поиск по точному имени на таких
          запросах возвращает пустоту, и агент либо сдаётся, либо зовёт неверный инструмент.
          Лестница ниже подбирает нужный инструмент по смыслу запроса.
        </p>

        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3">
          <p className="text-xs font-medium text-foreground">Как работает лестница</p>
          <dl className="flex flex-col gap-2 text-xs leading-relaxed text-muted-foreground">
            <div className="flex gap-2">
              <dt className="shrink-0 font-mono text-foreground">L0</dt>
              <dd>
                Точное или префиксное совпадение имени. Самый дешёвый уровень: если агент назвал
                инструмент верно, поиск завершается здесь.
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 font-mono text-foreground">L1</dt>
              <dd>
                BM25 по имени, описанию и синонимам — поиск по словам. Результат принимается, если
                уверенность не ниже 0.35, иначе управление уходит выше.
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 font-mono text-foreground">L2</dt>
              <dd>
                Гибрид BM25 и векторной близости (вес 50/50) на модели Model2Vec. Включается только
                когда BM25 не уверен — то есть на перефразированных запросах, где совпадения слов
                нет вовсе.
              </dd>
            </div>
          </dl>
        </div>

        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3">
          <p className="text-xs font-medium text-foreground">Почему именно Model2Vec</p>
          <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-relaxed text-muted-foreground">
            <li>
              Статические эмбеддинги без трансформера на запрос: поиск считается за миллисекунды на
              CPU, GPU не нужен.
            </li>
            <li>
              Работает локально и оффлайн — запросы агента не уходят в чужой API, платы за токены
              нет.
            </li>
            <li>
              Модель <span className="font-mono">potion-multilingual-128M</span> многоязычная:
              русский запрос находит инструмент с английским описанием.
            </li>
                <li>
                  Векторы описаний считаются один раз и кэшируются, поиск их только сравнивает.
                </li>
              </ul>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  )
}
