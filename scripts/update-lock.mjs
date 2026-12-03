import fs from "node:fs/promises"
import { randomUUID } from "node:crypto"

export async function acquireProcessLock(file) {
  const token = randomUUID()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(file, "wx", 0o600)
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })) }
      finally { await handle.close() }
      return async () => {
        const owner = JSON.parse(await fs.readFile(file, "utf8"))
        if (owner.token === token) await fs.rm(file, { force: true })
      }
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      let owner
      try { owner = JSON.parse(await fs.readFile(file, "utf8")) }
      catch { throw Error("Файл блокировки ещё записывается или повреждён. Повторите запуск после остановки остальных установщиков.") }
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw Error("Повреждённый владелец блокировки; автоматическое обновление запрещено")
      try { process.kill(owner.pid, 0); throw Error(`Управляющий процесс или установщик уже работает: pid=${owner.pid}`) }
      catch (cause) { if (cause.code !== "ESRCH") throw cause }
      await fs.rm(file, { force: true })
    }
  }
  throw Error("Не удалось получить исключительную блокировку обновления")
}
