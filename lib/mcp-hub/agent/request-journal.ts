import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { getHubHome } from '../cache-dir'

const MAX_BYTES = 64 * 1024 ** 2
function dir(chatId: string) {
  if (!/^[a-z0-9_-]+$/i.test(chatId)) throw new Error('Некорректный чат')
  return path.join(getHubHome(),'agent','request-journal',chatId)
}
function atomic(file: string, text: string) {
  const temp = file + '.tmp'
  try {fs.writeFileSync(temp, text, {mode:0o600}); fs.renameSync(temp, file)}
  finally {fs.rmSync(temp, {force:true})}
}
export interface RequestTrace {runId?: string; revision?: string; reason?: string}
/** Store images by content hash once, rather than repeating base64 on every step. */
export function recordRequest(chatId: string, provider: string, model: string, body: unknown, trace: RequestTrace = {}) {
  const root = dir(chatId), blobRoot = path.join(root,'blobs')
  fs.mkdirSync(blobRoot,{recursive:true, mode:0o700})
  const id = `${Date.now()}-${crypto.randomUUID()}`, blobs = new Set<string>()
  const encoded = JSON.stringify(body)
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error('Запрос превышает лимит журнала 64 МБ')
  const compact = JSON.parse(JSON.stringify(body, (_key, value) => {
    // Both OpenAI data URIs and Anthropic image.source.data use string values.
    if (typeof value !== 'string' || value.length < 4096 || !(/^data:image\//.test(value) || /^[A-Za-z0-9+/]+={0,2}$/.test(value))) return value
    const hash = crypto.createHash('sha256').update(value).digest('hex')
    blobs.add(hash)
    const file=path.join(blobRoot,hash)
    if (!fs.existsSync(file)) atomic(file,value)
    return {$requestBlob:hash}
  }))
  const record = {id, at:Date.now(), provider, model, bytes:Buffer.byteLength(encoded), bodyHash:crypto.createHash('sha256').update(encoded).digest('hex'), ...trace, blobs:[...blobs], body:compact}
  atomic(path.join(root,id+'.json'), JSON.stringify(record))
  const files = fs.readdirSync(root).filter(n=>n.endsWith('.json')).sort().reverse()
  const referenced = new Set<string>()
  let used = 0
  files.forEach((name, i) => {
    const file = path.join(root,name)
    try {
      const entry = JSON.parse(fs.readFileSync(file,'utf8'))
      const hashes: string[] = entry.blobs ?? []
      const cost = fs.statSync(file).size + hashes.filter(h=>!referenced.has(h)).reduce((n,h)=>n+fs.statSync(path.join(blobRoot,h)).size,0)
      if(i>=20 || used+cost>MAX_BYTES) {fs.rmSync(file,{force:true});return}
      used+=cost; hashes.forEach(h=>referenced.add(h))
    } catch {fs.rmSync(file,{force:true})}
  })
  for (const hash of fs.readdirSync(blobRoot)) if(!referenced.has(hash)) fs.rmSync(path.join(blobRoot,hash),{force:true})
  return id
}
export function readRequests(chatId: string) {
  const root=dir(chatId)
  if(!fs.existsSync(root))return []
  return fs.readdirSync(root).filter(n=>n.endsWith('.json')).sort().reverse().slice(0,20).flatMap(n=>{
    try {
      const {id,at,provider,model,bytes,bodyHash,runId,revision,reason}=JSON.parse(fs.readFileSync(path.join(root,n),'utf8'))
      return [{id,at,provider,model,bytes,bodyHash,runId,revision,reason}]
    } catch {return []}
  })
}
export function readRequest(chatId: string, id: string) {
  if(!/^[a-z0-9_-]+$/i.test(id))throw new Error('Некорректный запрос')
  const root=dir(chatId)
  return JSON.parse(fs.readFileSync(path.join(root,id+'.json'),'utf8'), (_key,value) => {
    if (value && typeof value === 'object' && typeof value.$requestBlob === 'string') {
      if(!/^[a-f0-9]{64}$/.test(value.$requestBlob))throw new Error('Некорректный хеш')
      return fs.readFileSync(path.join(root,'blobs',value.$requestBlob),'utf8')
    }
    return value
  })
}
export function removeRequests(chatId: string) { fs.rmSync(dir(chatId), {recursive:true,force:true}) }
