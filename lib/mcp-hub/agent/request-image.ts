/** Lightweight browser/server inspection. Full decoding is performed before send. */
export function inspectRequestImage(data: string): {mime: string; w: number; h: number; tokens: number} | null {
  try {
    const b = Uint8Array.from(atob(data.slice(0, 262144)), c => c.charCodeAt(0)), v = new DataView(b.buffer)
    let w = 0, h = 0, mime = ''
    if (b.length >= 24 && b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71) { w = v.getUint32(16); h = v.getUint32(20); mime = 'image/png' }
    else if (b.length >= 12 && String.fromCharCode(...b.slice(0,3)) === 'GIF') {w = v.getUint16(6,true); h = v.getUint16(8,true); mime = 'image/gif'}
    else if (b.length >= 30 && String.fromCharCode(...b.slice(8,12)) === 'WEBP') {
      mime = 'image/webp'
      const kind = String.fromCharCode(...b.slice(12,16))
      if (kind === 'VP8X') { w = 1 + b[24] + (b[25]<<8) + (b[26]<<16); h = 1 + b[27] + (b[28]<<8) + (b[29]<<16) }
      if (kind === 'VP8L') { const bits = v.getUint32(21,true); w = 1 + (bits & 0x3fff); h = 1 + ((bits >> 14) & 0x3fff) }
      if (kind === 'VP8 ') {w = v.getUint16(26,true) & 0x3fff; h = v.getUint16(28,true) & 0x3fff}
    } else if (b[0] === 255 && b[1] === 216) {
      mime = 'image/jpeg'
      for (let i = 2; i + 9 < b.length;) {
        if (b[i] !== 255) {i++;continue}
        const marker = b[i+1]
        if (marker >= 192 && marker <= 207 && ![196,200,204].includes(marker)) {h=v.getUint16(i+5);w=v.getUint16(i+7);break}
        const len=v.getUint16(i+2); if(len<2)break; i+=2+len
      }
    }
    if (!mime || !w || !h || w*h > 80_000_000) return null
    const scale = Math.min(1,1568/Math.max(w,h))
    return {mime,w,h,tokens:Math.min(1600,Math.ceil(w*scale*h*scale/750))}
  } catch {return null}
}
