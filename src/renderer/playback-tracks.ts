import type Hls from 'hls.js'
import { matchingTrack, type TrackChoice, type ViewingChoices } from './playback-preferences'
import type { parseSubtitles } from './subtitles'

type NativeAudio = { enabled: boolean; label: string; language: string; kind?: string }
export type NativeVideo = HTMLVideoElement & { audioTracks?: ArrayLike<NativeAudio> & EventTarget }
type PlaylistTrack = Hls['audioTracks'][number]

export const external = new WeakMap<HTMLVideoElement, { track: TextTrack; rows: ReturnType<typeof parseSubtitles>; offset: number }>()
const importedTracks = new WeakSet<TextTrack>()

/** 浏览器不能删除 addTextTrack 创建的轨道；清空字幕后仍要排除旧轨道。 */
export function nativeSubtitles(video: HTMLVideoElement) {
  return Array.from(video.textTracks).filter(track => !importedTracks.has(track) && ['subtitles', 'captions'].includes(track.kind))
}

/** 仅当前媒体持有外挂字幕及其时间轴，不能用文件名或内容作为下一集的偏好。 */
export function importTrack(video: HTMLVideoElement, rows: ReturnType<typeof parseSubtitles>) {
  const track = external.get(video)?.track ?? video.addTextTrack('subtitles', '外挂字幕')
  importedTracks.add(track)
  external.set(video, { track, rows, offset: 0 })
}

function describe(track: PlaylistTrack | NativeAudio | TextTrack): TrackChoice {
  if ('name' in track) {
    return { language: track.lang, label: track.name, forced: track.forced,
      channels: track.channels, characteristics: track.characteristics }
  }
  return { language: track.language, label: track.label, kind: track.kind }
}

/** 手选时只记描述；自动恢复、回退到默认轨道时不改写用户意图。 */
export function selectAudio(video: NativeVideo, hls: Hls | null, index: number, choices?: ViewingChoices) {
  const audio = hls ? hls.audioTracks : Array.from(video.audioTracks ?? [])
  if (!audio[index]) return
  if (choices) choices.audio = describe(audio[index])
  if (hls) {
    if (hls.audioTrack !== index) hls.audioTrack = index
  } else {
    Array.from(video.audioTracks ?? []).forEach((track, order) => { track.enabled = order === index })
  }
}

/** 关闭字幕是显式选择，导入本地字幕不覆盖之前的语言选择。 */
export function selectSubtitle(video: NativeVideo, hls: Hls | null, index: number, choices?: ViewingChoices) {
  const native = nativeSubtitles(video)
  const subtitles = hls ? hls.subtitleTracks : native
  if (index >= 0 && !subtitles[index]) return
  if (choices && index !== -2) choices.subtitles = index === -1 ? 'off' : describe(subtitles[index])
  if (hls) {
    const target = Math.max(-1, index)
    if (hls.subtitleTrack !== target) hls.subtitleTrack = target
  } else {
    native.forEach((track, order) => { track.mode = order === index ? 'showing' : 'disabled' })
  }
  const loaded = external.get(video)
  if (loaded) loaded.track.mode = index === -2 ? 'showing' : 'disabled'
}

/** 轨道晚于媒体元数据到达时也重新匹配，不能依赖工具面板挂载。 */
export function restoreTracks(video: NativeVideo, hls: Hls | null, choices: ViewingChoices) {
  if (choices.audio) {
    const audio = hls ? hls.audioTracks : Array.from(video.audioTracks ?? [])
    const index = matchingTrack(choices.audio, audio.map(describe))
    if (index !== undefined) selectAudio(video, hls, index)
  }
  if (external.get(video)?.track.mode === 'showing') {
    selectSubtitle(video, hls, -2)
    return
  }
  if (!choices.subtitles) return
  const subtitles = hls ? hls.subtitleTracks : nativeSubtitles(video)
  const index = choices.subtitles === 'off' ? -1 : matchingTrack(choices.subtitles, subtitles.map(describe))
  if (index !== undefined) selectSubtitle(video, hls, index)
}

/** 原生 HLS 可能动态新增音轨或字幕；媒体解绑时一起释放监听器和外挂字幕。 */
export function watchNativeTracks(video: NativeVideo, restore: () => void) {
  const audio = video.audioTracks
  audio?.addEventListener('addtrack', restore)
  video.textTracks.addEventListener('addtrack', restore)
  return function detachTracks() {
    audio?.removeEventListener('addtrack', restore)
    video.textTracks.removeEventListener('addtrack', restore)
    const local = external.get(video)
    if (!local) return
    local.track.mode = 'hidden'
    while (local.track.cues?.length) local.track.removeCue(local.track.cues[0])
    local.track.mode = 'disabled'
    external.delete(video)
  }
}
