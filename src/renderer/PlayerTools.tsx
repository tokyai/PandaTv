import { useEffect, useRef, useState, type ReactNode } from 'react'
import type Hls from 'hls.js'
import type { MediaItem, Playback, Quality } from '../contract/types'
import { clock, episodeHeading, episodeRanges, playableEpisodes, rangeOf } from '../contract/rules'
import type { OfflineRequest } from '../shared/api'
import { IconButton } from './components'
import { usePlaybackSession } from './PlaybackSession'
import { external, importTrack, nativeSubtitles, selectAudio, selectSubtitle, type NativeVideo } from './playback-tracks'
import { playbackBuffer } from './player-model'
import { downloadLabel, type DownloadSample } from './player-media'
import { errorText, useConfirm, useNotify, useUser } from './state'
import { parseSubtitles } from './subtitles'

type ToolsProps = {
  cacheContext?: { item: MediaItem; episode: number; episodeKey?: string; quality: Quality }
  download?: { readonly current: DownloadSample | undefined }
  switchReason?: string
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

function Tracks({ video, hls, media }: ToolsProps) {
  const notify = useNotify()
  const { choices } = usePlaybackSession()
  const importRevision = useRef(0)
  useEffect(() => () => { importRevision.current++ }, [media])
  const [, update] = useState(0)
  const local = external.get(video)
  const audio = hls ? hls.audioTracks : Array.from(video.audioTracks ?? [])
  const native = nativeSubtitles(video)
  const subtitles = hls ? hls.subtitleTracks : native
  const selectText = (index: number) => {
    selectSubtitle(video, hls, index, choices)
    update(value => value + 1)
  }
  const load = async (file: File) => {
    if (file.size > 4 * 1024 * 1024) return notify('字幕文件不能超过 4 MB')
    try {
      const revision = ++importRevision.current
      const text = await file.text()
      if (revision !== importRevision.current) return
      importTrack(video, parseSubtitles(text))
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
      selectAudio(video, hls, index, choices)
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

function CacheButtons({ context, media, title }: {
  context: NonNullable<ToolsProps['cacheContext']>; media: Playback; title: string
}) {
  const confirm = useConfirm()
  const notify = useNotify()
  const { item, episode, episodeKey, quality } = context
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<number[]>([episode])
  const [page, setPage] = useState(episode)
  const [busy, setBusy] = useState(false)
  const ranges = open ? episodeRanges(item.episodes ?? 1, item.episodeNumbers) : []
  const range = rangeOf(ranges, page)
  const visible = range ? playableEpisodes(item, range.from, range.to) : []
  function toggle(number: number) {
    if (selected.includes(number)) setSelected(selected.filter(value => value !== number))
    else if (selected.length < 100) setSelected([...selected, number])
    else notify('一次最多选择 100 集')
  }
  function selectPage() {
    const combined = [...new Set([...selected, ...visible])]
    if (combined.length > 100) return notify('一次最多选择 100 集，请减少选择')
    setSelected(combined)
  }
  function request(number: number): OfflineRequest {
    const current = number === episode
    const heading = episodeHeading(item, number)
    return {
      workId: item.id, workTitle: item.title, episode: number, quality,
      episodeKey: current ? episodeKey ?? item.episodeKeys?.[number - 1] : item.episodeKeys?.[number - 1],
      title: current ? title : [item.title, heading].filter(Boolean).join(' · '),
      url: current ? media.url : undefined,
    }
  }
  async function cache(batch: boolean) {
    const offline = window.panda.offline
    if (!offline || media.format !== 'mp4' || busy) return
    const numbers = batch ? [...selected].sort((a, b) => a - b) : [episode]
    if (!numbers.length) return
    // 确认框与实际提交复用同一批快照，避免确认期间目录更新或自动换集改变授权范围。
    const requests = numbers.map(request)
    const labels = numbers.map(number => episodeHeading(item, number)).join('、')
    const approved = await confirm({
      title: batch ? '确认有权缓存所选 ' + requests.length + ' 集？' : '确认有权缓存此 MP4？',
      description: batch
        ? item.title + ' · ' + labels + '。仅在你有权保存以上各集时继续。只缓存 MP4，视频、片名和集数保存在本机。'
        : title + '。仅在你有权保存此视频时继续。本次确认只适用于当前视频，副本和片名将保存在本机。',
      confirm: '我有权缓存，开始保存',
    })
    if (!approved) return
    setBusy(true)
    try {
      const count = await offline.enqueue(requests)
      if (count === 'full') return notify('本机最多保存 100 条，请减少选择或删除已有缓存')
      if (!count) return notify('所选视频已在离线缓存中，失败项可在缓存页重试')
      setOpen(false)
      const skipped = count < requests.length ? '，已跳过重复项' : ''
      notify('已加入 ' + count + ' 项' + skipped + '，可在「我的 → 离线缓存」查看进度或取消')
    } catch { notify('无法加入缓存队列，请检查本机存储和片源') }
    finally { setBusy(false) }
  }
  return <>
    <button disabled={busy} onClick={() => void cache(false)}>缓存 MP4</button>
    {(item.episodeNumbers?.length ?? item.episodes ?? 1) > 1 &&
      <button aria-expanded={open} onClick={() => setOpen(!open)}>批量缓存</button>}
    {open && <div className="offline-picker" role="group" aria-label="选择缓存剧集">
      {ranges.length > 1 && <select aria-label="缓存选集范围" value={range?.from} onChange={e => setPage(Number(e.target.value))}>
        {ranges.map(entry => <option key={entry.from} value={entry.from}>{entry.label}</option>)}
      </select>}
      <div className="offline-picker__episodes">
        {visible.map(number => <button key={number} aria-pressed={selected.includes(number)}
          aria-label={episodeHeading(item, number) ?? String(number)} onClick={() => toggle(number)}>{number}</button>)}
      </div>
      <button onClick={selectPage}>全选本页</button>
      <button onClick={() => setSelected([])}>清空</button>
      <button disabled={busy || !selected.length} onClick={() => void cache(true)}>缓存所选 {selected.length} 集</button>
      <p>仅保存 MP4，非 MP4 会标记为失败并继续下一集。</p>
    </div>}
  </>
}

/** 仅在展开时采样播放状态，不收集片源请求地址。 */
export function PlayerTools(props: ToolsProps) {
  const { close, video, media, hls, line, children } = props
  const [, tick] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const loop = Boolean(state.settings.loopEpisode)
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
        {window.panda.offline && media.format === 'mp4' && props.cacheContext &&
          <CacheButtons context={props.cacheContext} media={media} title={props.title}
            key={props.cacheContext.item.id + ':' + props.cacheContext.episode} />}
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
        <p>向前已缓冲 {buffer.ahead.toFixed(1)} 秒{quality && ' · 丢帧 ' + quality.droppedVideoFrames + ' / ' + quality.totalVideoFrames}</p>
        <p>实测下载速度 {downloadLabel(props.download?.current, performance.now())}
          {hls && Number.isFinite(hls.bandwidthEstimate) && ' · 估算带宽 ' + (hls.bandwidthEstimate / 1e6).toFixed(1) + ' Mbps'}</p>
        <p>换源原因 {props.switchReason ?? '尚未换源'}</p>
      </section>
    </div>
  </div>
}
