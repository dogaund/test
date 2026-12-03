import fs from 'node:fs/promises'
import { deflateRawSync } from 'node:zlib'

export function zipBytes(files: Record<string, string | Buffer>, deflate = false): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const filename = Buffer.from(name), bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
    const packed = deflate ? deflateRawSync(bytes) : bytes
    let crc = 0xffffffff
    for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1 }
    crc = (crc ^ 0xffffffff) >>> 0
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt16LE(deflate ? 8 : 0, 8)
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(filename.length, 26)
    local.push(header, filename, packed)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x800, 8); record.writeUInt16LE(deflate ? 8 : 0, 10)
    record.writeUInt32LE(crc, 16); record.writeUInt32LE(packed.length, 20); record.writeUInt32LE(bytes.length, 24); record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(offset, 42)
    central.push(record, filename); offset += header.length + filename.length + packed.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}
export const releaseFiles = (extra: Record<string, string> = {}) => ({
  'package.json': '{"name":"fixture","version":"1.0.0"}',
  'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
  'app/page.tsx': 'new application',
  'scripts/managed-launch.mjs': 'new launcher',
  'update-manifest.json': JSON.stringify({ format: 'mcp-hub-full-update', version: 1, dataSchema: 1, release: 'fixture-v2' }),
  ...extra,
})
export async function writeZip(file: string, extra: Record<string, string> = {}, deflate = false) {
  await fs.writeFile(file, zipBytes(releaseFiles(extra), deflate))
}
