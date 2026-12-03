import type { ChatMessage } from '../protocol'
import { inspectRequestImage } from './request-image'

export async function validateRequestImages(messages: ChatMessage[]) {
  const {loadImage} = await import('@napi-rs/canvas')
  for (const message of messages) for (const image of message.images ?? []) {
    const info = inspectRequestImage(image.data)
    if (!info || info.mime !== image.mimeType || image.data.length % 4 || Buffer.from(image.data, 'base64').toString('base64') !== image.data) throw new Error('Некорректное изображение или MIME base64')
    try {await loadImage(Buffer.from(image.data, 'base64'))} catch {throw new Error('Повреждённое изображение: base64 декодируется, но картинка не читается')}
  }
}
