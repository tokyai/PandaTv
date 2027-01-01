import { clock } from '../contract/rules'

export type ScrubPoint = { ratio: number; position: number; fine: boolean }

/** 上移后按水平位移细调。进出细调时都以最后的预览位置为准，避免松手跳回指尖下方。 */
export function scrubPoint(previous: ScrubPoint | undefined, ratio: number, lift: number, duration: number): ScrubPoint {
  const fine = lift >= (previous?.fine ? 24 : 40)
  // 松手时手指会有少量横向偏移，退出细调的最后一步也保持低灵敏度。
  const span = fine || previous?.fine ? Math.min(60, duration / 10) : duration
  const target = previous ? previous.position + (ratio - previous.ratio) * span : ratio * duration
  return { ratio, position: Math.min(duration, Math.max(0, target)), fine }
}

/** 时间和小数部分使用同一刻度，避免跨整秒时显示错误。 */
export function previewTime(seconds: number): string {
  const tenths = Math.floor(seconds * 10)
  return clock(tenths / 10) + '.' + tenths % 10
}

/** 同一段缓冲可重复触发 waiting，必须先有新的播放进度才能计入下一次。 */
export class RebufferWindow {
  private times: number[] = []
  private anchor?: number
  private advancing = false

  /** 起播、暂停和拖动后重新观察真实进度，换线或切画质时清除旧线路样本。 */
  reset(clearHistory = false) {
    this.anchor = undefined
    this.advancing = false
    if (clearHistory) this.times = []
  }

  /** 仅在播放器报告已起播且处于连续播放状态时调用。 */
  progress(position: number) {
    this.anchor ??= position
    if (position - this.anchor >= 0.1) this.advancing = true
  }

  /** 60 秒滚动窗口内出现三个独立的有效卡顿才给出建议。 */
  waiting(now: number): boolean {
    const valid = this.advancing
    this.reset()
    if (!valid) return false
    this.times = this.times.filter(time => now - time <= 60_000)
    this.times.push(now)
    if (this.times.length < 3) return false
    this.times = []
    return true
  }
}

const WIDTH = 160
const HEIGHT = 90
const COLUMNS = 10
const ROWS = 10
const MAX_DISTANCE = 0.65

/** 找不到足够接近的采样时返回 -1，进度条只显示目标时间。 */
export function closestFrame(times: readonly number[], target: number): number {
  let closest = -1
  let distance = MAX_DISTANCE
  for (let index = 0; index < times.length; index++) {
    const delta = Math.abs(times[index] - target)
    if (delta <= distance) {
      closest = index
      distance = delta
    }
  }
  return closest
}

/** 仅复用主播放器解码过的画面。代理禁用缓存，第二个网络视频会重复拉流。 */
export class PreviewFrames {
  private sheet?: CanvasRenderingContext2D
  private times: number[] = []
  private next = 0
  private lastCapture = -Infinity
  private unavailable = false

  /** 每秒至多采一张小图，环形覆盖。单条线路最多占用约 5.5 MiB 像素。 */
  capture(video: HTMLVideoElement, now: number) {
    if (this.unavailable || now - this.lastCapture < 1000 || video.seeking || video.readyState < 2 ||
        !video.videoWidth || !video.videoHeight || video.mediaKeys || document.hidden) return
    this.lastCapture = now
    try {
      if (!this.sheet) {
        const canvas = document.createElement('canvas')
        canvas.width = WIDTH * COLUMNS
        canvas.height = HEIGHT * ROWS
        this.sheet = canvas.getContext('2d') ?? undefined
      }
      if (!this.sheet) { this.unavailable = true; return }
      const scale = Math.min(WIDTH / video.videoWidth, HEIGHT / video.videoHeight)
      const width = video.videoWidth * scale
      const height = video.videoHeight * scale
      const x = this.next % COLUMNS * WIDTH
      const y = Math.floor(this.next / COLUMNS) * HEIGHT
      this.sheet.clearRect(x, y, WIDTH, HEIGHT)
      this.sheet.drawImage(video, x + (WIDTH - width) / 2, y + (HEIGHT - height) / 2, width, height)
      this.times[this.next] = video.currentTime
      this.next = (this.next + 1) % (COLUMNS * ROWS)
    } catch {
      // 部分 WebView 禁止读取视频像素，同一片源不再重复尝试。
      this.clear()
      this.unavailable = true
    }
  }

  /** 只展示目标附近的帧。未经过的位置不借用其他时刻的画面。 */
  draw(canvas: HTMLCanvasElement, target: number): boolean {
    if (!this.sheet) return false
    const closest = closestFrame(this.times, target)
    if (closest < 0) return false
    try {
      const context = canvas.getContext('2d')
      if (!context) return false
      const x = closest % COLUMNS * WIDTH
      const y = Math.floor(closest / COLUMNS) * HEIGHT
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.drawImage(this.sheet.canvas, x, y, WIDTH, HEIGHT, 0, 0, canvas.width, canvas.height)
      return true
    } catch {
      // 丢失画布上下文时不能中断主播放器。
      return false
    }
  }

  /** 换源和退出时立即释放像素，避免把上一条线路的画面带到新时间轴。 */
  clear() {
    if (this.sheet) this.sheet.canvas.width = this.sheet.canvas.height = 0
    this.sheet = undefined
    this.times = []
    this.next = 0
    this.lastCapture = -Infinity
    this.unavailable = false
  }
}

export type DownloadSample = { bytesPerSecond: number; end: number }

/** 仅使用已完成请求的实际媒体字节和完整请求耗时，时间戳均来自 performance 时钟。 */
export function measureDownload(bytes: number, start: number, end: number): DownloadSample | undefined {
  if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start) return
  return { bytesPerSecond: bytes * 1000 / (end - start), end }
}

/** 原生媒体没有逐片回调。只接受当前视频的网络响应，排除命中缓存和被隐藏的统计值。 */
export function videoDownload(
  entry: Pick<PerformanceResourceTiming, 'initiatorType' | 'name' | 'startTime' | 'responseEnd' | 'transferSize' | 'encodedBodySize'>,
  currentSrc: string, attachedAt: number,
) {
  if (entry.initiatorType !== 'video' || entry.name !== currentSrc || entry.startTime < attachedAt ||
      !(entry.transferSize > 0) || currentSrc.includes('/offline/')) return
  return measureDownload(entry.encodedBodySize, entry.startTime, entry.responseEnd)
}

/** 老 WebView 可能只有部分性能接口，注册失败时保留原生播放。 */
export function observeVideoDownloads(video: HTMLVideoElement, onSample: (sample: DownloadSample) => void) {
  if (typeof PerformanceObserver === 'undefined') return
  const attachedAt = performance.now()
  try {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const sample = videoDownload(entry as PerformanceResourceTiming, video.currentSrc, attachedAt)
        if (sample) onSample(sample)
      }
    })
    observer.observe({ entryTypes: ['resource'] })
    return observer
  } catch {
    return undefined
  }
}

/** 诊断每秒刷新，停止传输后不再把上一次的读数当作当前速度。 */
export function downloadLabel(sample: DownloadSample | undefined, now: number): string {
  if (!sample) return '不可用'
  if (now - sample.end > 8000) return '暂无近期样本'
  const speed = sample.bytesPerSecond
  if (speed >= 1_000_000) return (speed / 1_000_000).toFixed(2) + ' MB/s'
  if (speed >= 1000) return (speed / 1000).toFixed(1) + ' KB/s'
  return Math.round(speed) + ' B/s'
}
