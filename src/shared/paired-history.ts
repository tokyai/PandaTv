import { sha256Hex } from './hash'

const utf8 = new TextEncoder()
const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

/** 配对信息独立保存在应用私有目录，界面只读摘要，撤销不影响普通历史。 */
export function historyPairing(load: () => Promise<string | null>, save: (raw: string) => Promise<void>) {
  const read = async () => {
    const code: unknown = JSON.parse(await load() ?? 'null')
    if (code !== null && !valid(code)) throw new Error('INVALID_PAIR')
    return code
  }
  return {
    read,
    fingerprint: async () => {
      const code = await read()
      return code ? sha256Hex(code).slice(0, 10) : null
    },
    replace: async (code: string | null) => {
      if (code !== null && !valid(code)) throw new Error('INVALID_PAIR')
      await save(JSON.stringify(code))
    },
  }
}

function keyFor(code: string) {
  if (!valid(code)) throw new Error('PAIR_REQUIRED')
  const bytes = Uint8Array.from(code.match(/../g)!, byte => parseInt(byte, 16))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/** 复用现有传输，仅持有本次配对码的两端可读写进度。 */
export async function sealPairedHistory(json: string, code: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const header = 'PWP1.' + Date.now()
  const key = await keyFor(code)
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(header) }, key, utf8.encode(json))
  const data = new Uint8Array(encrypted)
  let binary = String.fromCharCode(...iv)
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192))
  return header + '.' + btoa(binary)
}

/** 校验配对与时效后才允许进入历史合并流程。 */
export async function openPairedHistory(frame: string, code: string) {
  const [tag, at, body, extra] = frame.split('.')
  if (tag !== 'PWP1' || !/^\d{13}$/.test(at) || !body || extra !== undefined || Math.abs(Date.now() - Number(at)) > 120000) {
    throw new Error('PAIR_REQUIRED')
  }
  const bytes = Uint8Array.from(atob(body), ch => ch.charCodeAt(0))
  const key = await keyFor(code)
  const iv = bytes.subarray(0, 12)
  const additionalData = utf8.encode(tag + '.' + at)
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, bytes.subarray(12))
  return new TextDecoder().decode(plain)
}
