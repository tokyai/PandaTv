type Subtitle = { start: number; end: number; text: string }

function seconds(raw: string) {
  const parts = raw.trim().replace(',', '.').split(':').map(Number)
  if (parts.length === 2) parts.unshift(0)
  if (parts.length !== 3) return NaN
  return parts[0] * 3600 + parts[1] * 60 + parts[2]
}

/** 仅读取文本和时间，不执行 ASS 绘图、样式或内嵌资源。 */
export function parseSubtitles(input: string): Subtitle[] {
  const rows: Subtitle[] = []
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const append = (start: number, end: number, content: string) => {
    const plain = content.replace(/\{[^}]*\}|<[^>]*>/g, '').trim()
    if (Number.isFinite(start) && start >= 0 && start < end && end <= 604800 && plain) {
      rows.push({ start, end, text: plain })
    }
  }
  if (/^\[Events\]/im.test(text)) {
    for (const line of text.split('\n')) {
      if (!/^Dialogue:/i.test(line)) continue
      const values = line.split(',')
      append(seconds(values[1] ?? ''), seconds(values[2] ?? ''), values.slice(9).join(',').replace(/\\[nN]/g, '\n'))
    }
  } else {
    for (const block of text.split(/\n[ \t]*\n+/)) {
      const lines = block.split('\n')
      const index = lines.findIndex(line => line.includes('-->'))
      if (index < 0) continue
      const [from, to] = lines[index].split('-->')
      append(seconds(from), seconds(to.trim().split(/\s/)[0]), lines.slice(index + 1).join('\n'))
    }
  }
  if (!rows.length || rows.length > 30000) throw new Error('INVALID_SUBTITLE')
  return rows
}
