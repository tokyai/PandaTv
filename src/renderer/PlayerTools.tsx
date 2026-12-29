import { useEffect, useRef, useState, type ReactNode } from 'react'
import type Hls from 'hls.js'
import type { Playback } from '../contract/types'
import { clock } from '../contract/rules'
import { IconButton } from './components'
import { usePlaybackSession } from './PlaybackSession'
import { playbackBuffer } from './player-model'
import { errorText, useConfirm, useNotify, useUser } from './state'
import { parseSubtitles } from './subtitles'

type NativeVideo = HTMLVideoElement & {
  audioTracks?: ArrayLike<{ enabled: boolean; label: string; language: string }>
}
type ToolsProps = {
  video: NativeVideo; hls: Hls | null; line?: string; media: Playback; title: string
  chapterKey: string; seriesKey: string; close(): void; replay(): void
  children?: ReactNode
}

function SleepTimer() {
  const { sleep, setSleep } = usePlaybackSession()
  let label = '未开启'
  if (sleep && 'until' in sleep) label = '剩余 ' + clock(Math.max(0, (sleep.until - Date.now()) / 1000))
  if (sleep && 'episodes' in sleep) label = '再看 ' + sleep.episodes + ' 集'
  return <section>
    <h3>定时关闭 <small>{label}</small></h3>
    <div className="play-options">
      {[15, 30, 60, 90].map(minutes => <button key={minutes}
        onClick={() => setSleep({ until: Date.now() + minutes * 60000 })}>{minutes} 分钟</button>)}
      {[1, 2, 3].map(episodes => <button key={episodes}
        onClick={() => setSleep({ episodes })}>{episodes === 1 ? '本集结束' : '再看 ' + episodes + ' 集'}</button>)}
      {sleep && <button onClick={() => setSleep()}>取消定时</button>}
    </div>
  </section>
}

function Chapters({ video, chapterKey, seriesKey }: ToolsProps) {
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const [key, setKey] = useState(state.chapterPresets?.[chapterKey] ? chapterKey : seriesKey)
  const saved = state.chapterPresets?.[key]
  const [intro, setIntro] = useState(saved?.intro ?? 0)
  const [outro, setOutro] = useState(saved?.outro ?? 0)
  const save = async () => {
    if (![intro, outro].every(n => Number.isFinite(n) && n >= 0 && n <= 3600) || intro + outro >= video.duration) {
      return notify('请检查片头、片尾秒数及总时长')
    }
    try {
      await dispatch({ type: 'chapters', key, value: { intro, outro } })
      notify(state.settings.skipIntro ? '跳过设置已保存' : '已保存，可在设置中开启自动跳过')
    } catch (error) { notify(errorText(error)) }
  }
  return <section>
    <h3>片头片尾 <small>单位为秒，设为 0 恢复片源标记</small></h3>
    <div className="play-options">
      <select aria-label="片头片尾范围" value={key} onChange={event => {
        const target = event.target.value
        setKey(target)
        setIntro(state.chapterPresets?.[target]?.intro ?? 0)
        setOutro(state.chapterPresets?.[target]?.outro ?? 0)
      }}>
        <option value={seriesKey}>全剧通用</option>
        {chapterKey !== seriesKey && <option value={chapterKey}>仅当前线路</option>}
      </select>
      <label>片头 <input type="number" min="0" max="3600" value={intro} onChange={e => setIntro(Number(e.target.value))} /></label>
      <label>片尾 <input type="number" min="0" max="3600" value={outro} onChange={e => setOutro(Number(e.target.value))} /></label>
      <button onClick={() => setIntro(Math.floor(video.currentTime))}>此处结束片头</button>
      <button onClick={() => setOutro(Math.floor(video.duration - video.currentTime))}>此处开始片尾</button>
      <button onClick={() => void save()}>保存标记</button>
    </div>
  </section>
}

const external = new WeakMap<HTMLVideoElement, { track: TextTrack; rows: ReturnType<typeof parseSubtitles>; offset: number }>()
function setOffset(video: HTMLVideoElement, seconds: number) {
  const data = external.get(video)
  if (!data || !Number.isFinite(seconds) || Math.abs(seconds) > 600) return
  data.offset = seconds
  const track = data.track
  track.mode = 'hidden'
  while (track.cues?.length) track.removeCue(track.cues[0])
  for (const row of data.rows) {
    const end = row.end + seconds
    if (end > 0) track.addCue(new VTTCue(Math.max(0, row.start + seconds), end, row.text))
  }
  track.mode = 'showing'
}

function Tracks({ video, hls }: ToolsProps) {
  const notify = useNotify()
  const [, update] = useState(0)
  const local = external.get(video)
  const audio = hls ? hls.audioTracks : Array.from(video.audioTracks ?? [])
  const native = Array.from(video.textTracks).filter(track => track !== local?.track && ['subtitles', 'captions'].includes(track.kind))
  const subtitles = hls ? hls.subtitleTracks : native
  const selectText = (index: number) => {
    if (hls) hls.subtitleTrack = index < 0 ? -1 : index
    else native.forEach((track, i) => { track.mode = index === i ? 'showing' : 'disabled' })
    const loaded = external.get(video)
    if (loaded) loaded.track.mode = index === -2 ? 'showing' : 'disabled'
    update(value => value + 1)
  }
  const load = async (file: File) => {
    if (file.size > 4 * 1024 * 1024) return notify('字幕文件不能超过 4 MB')
    try {
      const rows = parseSubtitles(await file.text())
      const track = local?.track ?? video.addTextTrack('subtitles', '外挂字幕')
      external.set(video, { track, rows, offset: 0 })
      setOffset(video, 0)
      selectText(-2)
    } catch { notify('无法加载字幕，请选择 UTF-8 编码的 SRT、VTT 或 ASS 文件') }
  }
  const audioIndex = hls ? hls.audioTrack : Array.from(video.audioTracks ?? []).findIndex(track => track.enabled)
  let textIndex = hls ? hls.subtitleTrack : native.findIndex(track => track.mode === 'showing')
  if (local?.track.mode === 'showing') textIndex = -2
  return <section><h3>字幕与音轨</h3><div className="play-options">
    {audio.length > 1 && <select aria-label="音轨" value={audioIndex} onChange={event => {
      const index = Number(event.target.value)
      if (hls) hls.audioTrack = index
      else Array.from(video.audioTracks ?? []).forEach((track, i) => { track.enabled = i === index })
      update(value => value + 1)
    }}>{audio.map((track, i) => <option key={i} value={i}>{('name' in track ? track.name : track.label) || '音轨 ' + (i + 1)}</option>)}</select>}
    <select aria-label="字幕" value={textIndex} onChange={event => selectText(Number(event.target.value))}>
      <option value={-1}>关闭字幕</option>
      {subtitles.map((track, i) => <option key={i} value={i}>{('name' in track ? track.name : track.label) || '字幕 ' + (i + 1)}</option>)}
      {local && <option value={-2}>外挂字幕</option>}
    </select>
    <label className="play-file">导入字幕<input className="sr-only" type="file" accept=".srt,.ass,.vtt,text/vtt,application/x-subrip,text/x-ssa" onChange={event => {
      const file = event.target.files?.[0]
      if (file) void load(file)
      event.target.value = ''
    }} /></label>
    {local && <label>字幕偏移（秒） <input type="number" defaultValue={local.offset} step="0.5" min="-600" max="600"
      onChange={e => setOffset(video, Number(e.target.value))} /></label>}
  </div></section>
}

/** 仅在展开时采样播放状态，不收集片源请求地址。 */
export function PlayerTools(props: ToolsProps) {
  const { close, video, media, hls, line, children } = props
  const [, tick] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const loop = Boolean(state.settings.loopEpisode)
  const confirm = useConfirm()
  const cache = async () => {
    const offline = window.panda.offline
    if (!offline || media.format !== 'mp4') return
    const approved = await confirm({
      title: '确认有权缓存此 MP4？',
      description: props.title + '。仅在你有权保存此视频时继续。本次确认只适用于当前视频，副本和片名将保存在本机。',
      confirm: '我有权缓存，开始保存',
    })
    if (!approved) return
    try {
      notify('开始缓存，可在设置中查看进度或取消')
      const result = await offline.save(props.title, media.url)
      notify(result === 'saved' ? '缓存完成，可在设置中离线播放' : '已取消缓存')
    } catch { notify('缓存失败，请检查可用空间、片源和未完成任务') }
  }
  useEffect(() => {
    body.current?.focus({ preventScroll: true })
    const timer = setInterval(() => tick(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  const quality = video.getVideoPlaybackQuality?.()
  const buffer = playbackBuffer(video.buffered, video.currentTime, video.duration)
  return <div className="play-scrim" onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div className="play-tools" ref={body} role="dialog" aria-label="播放工具" tabIndex={-1} onKeyDown={e => {
      if (e.key === 'Escape') { e.preventDefault(); close() }
    }}>
      <header><strong>播放工具</strong><IconButton name="close" label="关闭播放工具" onClick={close} /></header>
      <div className="play-options">
        {children}
        {window.panda.offline && media.format === 'mp4' && <button onClick={() => void cache()}>缓存 MP4</button>}
        <button onClick={props.replay}>从头播放</button>
        <button aria-pressed={loop} onClick={() => {
          void dispatch({ type: 'settings', patch: { loopEpisode: !loop } }).catch(error => notify(errorText(error)))
        }}>单集循环</button>
      </div>
      <SleepTimer />
      <Chapters {...props} />
      <Tracks {...props} />
      <section><h3>播放诊断</h3>
        <p>{line || '自动线路'} · {media.format.toUpperCase()} · {video.videoWidth} × {video.videoHeight}</p>
        <p>已缓冲 {buffer.ahead.toFixed(1)} 秒{quality && ' · 丢帧 ' + quality.droppedVideoFrames + ' / ' + quality.totalVideoFrames}
          {hls && Number.isFinite(hls.bandwidthEstimate) && ' · 估算带宽 ' + (hls.bandwidthEstimate / 1e6).toFixed(1) + ' Mbps'}</p>
      </section>
    </div>
  </div>
}
