import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '@base-ui/react/dialog'
import { Slider } from '@base-ui/react/slider'
import type Hls from 'hls.js'
import type { DanmuColorMode, MediaItem, Playback, Quality, Settings, Speed } from '../contract/types'
import type { IconName } from './icons/names'
import { DANMU_AREAS, DANMU_COLOR_MODES, DANMU_MAX_BLOCK_WORD_LENGTH, DANMU_MAX_BLOCK_WORDS, DANMU_SPEEDS, DEFAULT_DANMU, HISTORY_SAVE_SECONDS, OSD_MS, PLAYER_IDLE_MS, QUALITIES, SEARCH_QUERY_MAX, SEEK_STEP_SECONDS, SPEEDS, UNMUTE_VOLUME, VOLUME_STEP } from '../contract/constants'
import { clock, endPosition, episodeHeading, episodeToPlay, nextEpisode, resumePosition, showSkipIntro, speedButtonLabel, speedLabel, startPosition, upNextSeconds, volumeIcon } from '../contract/rules'
import { fmt, t } from '../contract/copy'
import { extra } from '../copy.extra'
import type { Availability, DanmuFetchResult, PlaySources, WindowState } from '../shared/api'
import type { PlaybackRuntimeRules } from '../shared/api'
import { evaluateSwitch } from '../shared/rules/switch-budget'
import { shouldTakeOver } from '../shared/rules/buffer'
import type { BufferSample, BufferScene, FrameSample, SwitchEvent } from '../shared/rules/types'
import { dataAttr, Icon, IconButton, MediaImage, SelectMenu, wrapDialogTab } from './components'
import { FullscreenClock } from './FullscreenClock'
import { EpisodePicker } from './MobileEpisodes'
import { MobilePlayerPicker } from './MobilePlayerPicker'
import { DanmuOverlay } from './DanmuOverlay'
import { AirPlayCasting, DlnaCasting } from './PlayerCasting'
import { isDoubleTap, usePlayerGestures, type SwipePreview } from './player-gestures'
import { isPlayerRotated, playerPointerRatio } from './player-coordinates'
import { measureDownload, observeVideoDownloads, PreviewFrames, previewTime, RebufferWindow, scrubPoint, type DownloadSample, type ScrubPoint } from './player-media'
import { subscribeWindowState, useFullscreenLayout } from './fullscreen-layout'
import { coverZoomFor, MIN_VIDEO_ZOOM, videoFrameStyle, type PinchTarget, type VideoFitMode } from './video-frame'
import { countBlockedDanmu } from './danmu-engine'
import { errorText, useCatalogueRevision, useNotify, useRemote, useUser } from './state'
import { back, dismissBackLayer, episodePath, go, useBackHandler } from './router'
import { bufferedRanges, canPrepareNext, catalogueHint, latestBufferedEnd, needsStartupSeek, playbackBuffer, playbackHistory, playbackProgress, playbackWatch, qualityLevelIndex, resolutionQuality, unplayedBufferedRanges } from './player-model'
import { createFrameRateState, FRAME_SAMPLE_MS, sampleFrameRate } from './playback-adaptation'
import { lowerQuality, playbackPreferences as sessionPreferences } from './playback-preferences'
import { PausedFrameLoader, StartupSeekCheck, StartupWatchdog } from './startup-watchdog'
import { restoreTracks, watchNativeTracks } from './playback-tracks'
import { beginPlaybackMetric, recordPlaybackMetric } from '../shared/playback-metrics'
import { createVideoSampler, manualSwitchOffset, scorePlaybackOffsets, waitForSeek } from './playback-alignment'
import { isAppleMobile, isMobilePlatform, useDeviceLayout } from './device'
import { offlinePosition, offlineSource, saveOfflinePosition, type OfflineSource } from './OfflinePlayer'
import { checkAbort } from './abort'
import { PlayerTools } from './PlayerTools'
import { usePlaybackSession } from './PlaybackSession'
import { sameEpisode } from '../shared/user-state'

/** A source that has shown nothing this long after it was chosen is replaced. */
const START_MS = 15_000
/** A picture that stands still this long while nothing arrives is replaced the same way. */
const STALL_MS = 20_000
// A source that could not be chosen is asked for again by itself before the viewer is told:
// most such failures are a network that stumbled for a moment. Answers that asking again
// cannot change (no source carries the work or the episode) are shown at once.
const RESOLVE_TRIES = 2
const RESOLVE_AGAIN_MS = 800
const AUTO_LINE = '@automatic'
const SPEED_ITEMS = SPEEDS.map(value => ({ value, label: speedLabel(value) }))
const PICTURE_ITEMS: { value: VideoFitMode; label: string }[] = [
  { value: 'contain', label: extra.pictureContain },
  { value: 'cover', label: extra.pictureCover },
  { value: 'fill', label: extra.pictureFill },
]
const FINAL_ANSWERS: string[] = [extra.sourceUnavailable, extra.drpyAccessDenied, extra.drpyMissingDetail, extra.episodeLoginRequired,
  extra.noEpisode, extra.notFound, extra.invalidInput, extra.unsupportedPlayback, extra.linesExhausted, extra.customRouteNoneEnabled]
const finalAnswer = (error: unknown) => error instanceof Error && FINAL_ANSWERS.includes(error.message)

function chapterKeys(id: string, source?: Playback) {
  const line = source?.lineKey || source?.sourceKey
  const seriesKey = id + ':all'
  if (!line) return { chapterKey: seriesKey, seriesKey }
  const encoded = encodeURIComponent(line).replace(/[!'()*~]/g, c => '%' + c.charCodeAt(0).toString(16))
  return { chapterKey: encoded.length <= 378 ? id + ':line-' + encoded : seriesKey, seriesKey }
}

function networkAllowsPreload(settings: Settings) {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection
  if (connection?.saveData) return false
  return connection?.type !== 'cellular' || settings.mobilePreload
}
const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))
type ClockState = { position: number; duration: number; buffered: { start: number; end: number }[] }

function SeekThumbnail({ frames, target }: { frames: PreviewFrames; target: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const image = canvas.current
    if (image) image.hidden = !frames.draw(image, target)
  }, [frames, target])
  return <canvas ref={canvas} className="seek__image" width={160} height={90} aria-hidden="true" />
}

function PlaybackError({ error, retry, lines, onChangeLine, portalContainer }: {
  error: unknown; retry(): void; lines?: PlaySources; onChangeLine?(key: string): void; portalContainer?: HTMLElement | null
}) {
  const message = lines?.manual ? extra.manualLineFailed : errorText(error)
  const mobile = isMobilePlatform(window.panda.app.platform)
  const alternatives = lines?.list.filter(entry => entry.key !== lines.current) ?? []
  const alternativeItems = alternatives.map(entry => ({ value: entry.key, label: entry.name }))
  if (lines?.manual) alternativeItems.unshift({ value: AUTO_LINE, label: extra.automaticLine })
  const missing = message === extra.sourceUnavailable || message === extra.noEpisode
  return <div className="player__error empty" role="alert">
    {!mobile && <Icon name="alert" size="xl" />}
    <p className="empty__text">{mobile && <Icon name={missing ? 'search-x' : 'alert'} />}{message}</p>
    {mobile ? <div className="player__recovery">
      <button type="button" className="btn btn--primary" onClick={retry}><Icon name="refresh" size="sm" />{t.action.retry}</button>
      {onChangeLine && alternativeItems.length > 0 && (typeof PointerEvent !== 'undefined'
        ? <MobilePlayerPicker className="btn" label={extra.chooseLine} value="" items={alternativeItems} onChange={onChangeLine}>
          {extra.chooseLine}<Icon name="chevron-down" size="sm" />
        </MobilePlayerPicker>
        : <SelectMenu className="btn" label={extra.chooseLine} align="center" value="" portalContainer={portalContainer}
          items={alternativeItems} onChange={onChangeLine}>
          {extra.chooseLine}<Icon name="chevron-down" size="sm" />
        </SelectMenu>)}
    </div> : <button className="btn" onClick={retry}>{t.action.retry}</button>}
  </div>
}

interface LocalDanmuSettings {
  enabled: boolean
  opacity: number
  fontSize: number
  area: number
  speed: number
  colorMode: DanmuColorMode
  blockWords: string[]
}

function localDanmuFrom(settings: Settings): LocalDanmuSettings {
  return {
    enabled: settings.danmuEnabled ?? DEFAULT_DANMU.enabled,
    opacity: settings.danmuOpacity ?? DEFAULT_DANMU.opacity,
    fontSize: settings.danmuFontSize ?? DEFAULT_DANMU.fontSize,
    area: settings.danmuArea ?? DEFAULT_DANMU.area,
    speed: settings.danmuSpeed ?? DEFAULT_DANMU.speed,
    colorMode: (settings.danmuColorMode ?? DEFAULT_DANMU.colorMode) as DanmuColorMode,
    blockWords: settings.danmuBlockWords ? [...settings.danmuBlockWords] : [...DEFAULT_DANMU.blockWords],
  }
}

function mergeLocalDanmu(current: LocalDanmuSettings, patch: Partial<Settings>): LocalDanmuSettings {
  return {
    enabled: patch.danmuEnabled ?? current.enabled,
    opacity: patch.danmuOpacity ?? current.opacity,
    fontSize: patch.danmuFontSize ?? current.fontSize,
    area: patch.danmuArea ?? current.area,
    speed: patch.danmuSpeed ?? current.speed,
    colorMode: patch.danmuColorMode ?? current.colorMode,
    blockWords: patch.danmuBlockWords ?? current.blockWords,
  }
}

function sameLocalDanmu(a: LocalDanmuSettings, b: LocalDanmuSettings): boolean {
  return a.enabled === b.enabled && a.opacity === b.opacity && a.fontSize === b.fontSize &&
    a.area === b.area && a.speed === b.speed && a.colorMode === b.colorMode &&
    a.blockWords.length === b.blockWords.length && a.blockWords.every((word, index) => word === b.blockWords[index])
}

function usePlayerWindow(notify: ReturnType<typeof useNotify>) {
  const [windowState, setWindowState] = useState<WindowState>({ maximized: false, fullscreen: false })
  useEffect(function watchPlayerWindow() {
    let initial = true
    const unsubscribe = subscribeWindowState(value => {
      initial = false
      setWindowState(value)
    })
    void window.panda.window.getState().then(value => {
      if (initial) setWindowState(value)
    }).catch(error => notify(errorText(error)))
    return () => { initial = false; unsubscribe() }
  }, [notify])
  return windowState
}

/** 缓存文件直接进入共用媒体控件，绕开作品详情、目录和在线历史的选集流程。 */
export function OfflineMedia({ source }: { source: OfflineSource }) {
  const notify = useNotify()
  const windowState = usePlayerWindow(notify)
  const phone = useDeviceLayout(window.panda.app.platform) === 'phone'
  const rotate = phone && window.panda.window.rotatePlayerInPage
  const fullscreen = windowState.fullscreen
  const container = useRef<HTMLDivElement>(null)
  useLayoutEffect(function showOfflineFullscreen() {
    // 库页有独立的层叠上下文。原位全屏保留同一个 video，避免切换容器时丢失播放位置。
    const page = container.current?.closest<HTMLElement>('.page')
    if (!fullscreen || !page) return
    page.dataset.offlineFullscreen = ''
    return () => { delete page.dataset.offlineFullscreen }
  }, [fullscreen])
  const item: MediaItem = { id: source.key, title: source.title, type: 'movie', genres: [], poster: null, backdrop: null }
  return <div ref={container} className={fullscreen && rotate ? 'offline-player mobile-watch' : 'offline-player'}
    data-fullscreen={dataAttr(fullscreen)} data-fullscreen-view={dataAttr(fullscreen)} data-rotate-player={dataAttr(rotate)}>
    <PlayerMedia item={item} offline={source} requested={1} catalogueRevision={0} manualSelection={false}
      windowState={windowState} embedded fullscreenLayout={fullscreen} />
  </div>
}

export default function Player({
  id,
  episode: requested,
  requestedKey,
  embedded = false,
  fullscreenLayout,
  manualSelection = false,
  onEpisodeChange,
  onSelectEpisode,
}: {
  id: string
  episode: number
  requestedKey?: string
  embedded?: boolean
  fullscreenLayout?: boolean
  manualSelection?: boolean
  onEpisodeChange?: (episode: number, key?: string) => void
  onSelectEpisode?: (episode: number, key?: string, manual?: boolean) => void
}) {
  const { state } = useUser()
  const notify = useNotify()
  // PlayerMedia remounts when autoplay advances to the next episode.
  const windowState = usePlayerWindow(notify)
  const [history] = useState(() => state.history.find(entry => entry.id === id))
  const preferred = requested || Math.min(history?.episode ?? 1, 10000)
  const preferredKey = requested ? requestedKey : history?.episodeKey
  const item = useRemote(() => window.panda.data.subject(id), [id])
  const catalogueRevision = useCatalogueRevision(id)
  const availability = useRemote(() => window.panda.data.availability(id, preferred, preferredKey), [id, catalogueRevision, preferred, preferredKey], true)
  const [initial, setInitial] = useState<{ number: number; key?: string; catalogue?: Availability }>()
  useEffect(() => {
    if (initial || (!availability.data && !availability.error)) return
    const catalogue = availability.data
    const number = requested || (catalogue ? episodeToPlay(catalogue, preferred, preferredKey) : preferred)
    const key = requestedKey ?? (catalogue ? catalogue.episodeKeys?.[number - 1] : preferredKey)
    setInitial({ number, key, catalogue })
  }, [initial, requested, requestedKey, preferred, preferredKey, availability.data, availability.error])
  useEffect(() => {
    if (!embedded || !initial || !requested) return
    const key = requestedKey ?? availability.data?.episodeKeys?.[requested - 1]
    if (initial.number === requested && initial.key === key) return
    setInitial({ number: requested, key, catalogue: availability.data ?? initial.catalogue })
  }, [embedded, initial, requested, requestedKey, availability.data])
  const currentNumber = initial?.key && availability.data?.episodeKeys?.includes(initial.key)
    ? episodeToPlay(availability.data, initial.number, initial.key) : initial?.number
  useEffect(() => {
    if (currentNumber) onEpisodeChange?.(currentNumber, initial?.key)
  }, [currentNumber, initial?.key])
  const leaveLoading = () => {
    if (embedded) {
      if (dismissBackLayer()) return
      void window.panda.window.getState().then(s => {
        if (s.fullscreen) void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
        else back('/')
      }, () => back('/'))
      return
    }
    back('/detail/' + id)
  }
  if (!item.data || !initial) {
    const Shell = embedded ? 'div' : 'main'
    return <Shell className="player" data-embedded={dataAttr(embedded)} data-mini={dataAttr(embedded && !fullscreenLayout)} aria-busy={!item.error} data-error={dataAttr(item.error)} data-waiting={dataAttr(!item.error)}>
      <header className="player__top"><IconButton name="arrow-left" className="icon-btn--lg" label={fullscreenLayout ? t.player.exitFullscreen : t.action.back} onClick={leaveLoading} /></header>
      <div className="player__center">{item.error ? <PlaybackError error={item.error} retry={item.reload} />
        : <span className="spinner" role="status" aria-label={extra.loading} />}</div>
    </Shell>
  }
  // A refresh can replace the reference line. Keep showing the last known episode when its
  // identity disappears, until the viewer explicitly picks another entry.
  const incompatible = initial.key ? !availability.data?.episodeKeys?.includes(initial.key)
    : initial.catalogue && availability.data?.episodeKeys !== undefined
  const catalogue = incompatible ? initial.catalogue : availability.data
  const media: MediaItem = { ...item.data, ...catalogue, ...(item.data.type === 'variety' ? { unit: '期' as const } : {}) }
  return <PlayerMedia
    key={embedded ? `${media.id}:${initial.number}:${initial.key ?? ''}` : undefined}
    item={media}
    windowState={windowState}
    requested={initial.number}
    episodeKey={initial.key}
    catalogueRevision={catalogueRevision}
    embedded={embedded}
    fullscreenLayout={fullscreenLayout}
    manualSelection={manualSelection}
    onSelectEpisode={onSelectEpisode}
  />
}

function LockedScreen({ onUnlock }: { onUnlock: () => void }) {
  const [visible, setVisible] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lastTap = useRef<{ time: number; x: number; y: number }>(undefined)
  const reveal = (event?: React.MouseEvent) => {
    lastTap.current = event ? { time: Date.now(), x: event.clientX, y: event.clientY } : undefined
    clearTimeout(timer.current)
    setVisible(true)
    timer.current = setTimeout(() => setVisible(false), PLAYER_IDLE_MS)
  }
  const unlock = (event: React.MouseEvent) => {
    // A double tap at the edge may land on the control the first tap revealed.
    if (lastTap.current && event.detail && isDoubleTap(lastTap.current, event.clientX, event.clientY, Date.now())) return
    onUnlock()
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useBackHandler(true, reveal)

  return <>
    <button type="button" className="player__lock-shield" aria-label={extra.showUnlock}
      onClick={reveal} onContextMenu={event => event.preventDefault()} />
    {visible && <button type="button" className="player__unlock" aria-label={extra.unlockScreen} onClick={unlock}>
      <Icon name="lock" size="lg" />
    </button>}
  </>
}

function PlayerMedia({
  item,
  offline,
  windowState: { fullscreen, fullscreenLocked },
  requested,
  episodeKey,
  catalogueRevision,
  embedded = false,
  fullscreenLayout,
  manualSelection,
  onSelectEpisode,
}: {
  item: MediaItem & Availability
  offline?: OfflineSource
  windowState: WindowState
  requested: number
  episodeKey?: string
  catalogueRevision: number
  embedded?: boolean
  fullscreenLayout?: boolean
  manualSelection: boolean
  onSelectEpisode?: (episode: number, key?: string, manual?: boolean) => void
}) {
  const episode = episodeKey ? episodeToPlay(item, requested, episodeKey) : requested
  const { state, dispatch } = useUser()

  const notify = useNotify()
  const root = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const seekBar = useRef<HTMLDivElement>(null)
  const seekFill = useRef<HTMLElement>(null)
  const seekCursor = useRef<HTMLSpanElement>(null)
  const currentTimeLabel = useRef<HTMLTimeElement>(null)
  const seekDrag = useRef<{ id: number; x: number; y: number; rotated: boolean; point: ScrubPoint }>(undefined)
  const [previewFrames] = useState(() => new PreviewFrames())
  const seekDragFrame = useRef(0)
  const seekDragPending = useRef<{ x: number; y: number } | null>(null)
  const inlinePress = useRef(false)
  const handoff = useRef<HTMLCanvasElement>(null)
  const handoffPending = useRef(false)
  const bridgeActive = useRef(false)
  // Keep the last source that showed a picture until a replacement shows one too.
  const activeSource = useRef<Playback | null>(null)
  const sourceHealthy = useRef(false)
  const playRequested = useRef(true)
  const notifiedSwitchFailure = useRef<number | null>(null)
  const requestedSpeed = useRef<Speed>(sessionPreferences.speed ?? state.settings.speed)
  const activeSpeed = useRef<Speed>(sessionPreferences.activeSpeed ?? requestedSpeed.current)
  const panel = useRef<HTMLDivElement>(null)
  const panelClose = useRef<HTMLButtonElement>(null)
  const hls = useRef<Hls | null>(null)
  const download = useRef<DownloadSample>(undefined)
  const [switchReason, setSwitchReason] = useState<string>()
  // 首次加载只查一次本集断点。离线进度由缓存条目单独维护。
  const [initialHistory] = useState(() => {
    if (offline) return
    const identity = { id: item.id, episode, episodeKey }
    return state.history.find(entry => sameEpisode(entry, identity))
      ?? state.episodeHistory?.find(entry => sameEpisode(entry, identity))
  })
  // Requested playhead on the last presented source's timeline during a handoff.
  const retryPosition = useRef<number | null>(null)
  const prepared = useRef<number | undefined>(undefined)
  const started = useRef(false)
  const savingAt = useRef(-Infinity)
  const observedProgress = useRef<{ episode: number; position: number; at: number } | null>(null)
  const switchEvents = useRef<SwitchEvent[]>([])
  const bufferSamples = useRef<BufferSample[]>([])
  const detachMedia = useRef<(() => void) | undefined>(undefined)
  const installed = useRef<{ source: Playback; offset: number; targetPosition: number; positionTries: number; frame: PausedFrameLoader } | undefined>(undefined)
  /** Addresses rejected during the current recovery, until a replacement plays steadily. */
  const failedCandidates = useRef(new Set<string>())
  /** The last frame a healthy source showed, for aligning a switch away from a dead one. */
  const [sampler] = useState(createVideoSampler)
  const lastFrame = useRef<Promise<{ source: Playback; position: number; frame: FrameSample } | undefined> | undefined>(undefined)
  /** Replaces the attached source's playback after it fails; set while a source is installed. */
  const failCurrent = useRef<(() => void) | undefined>(undefined)
  const [currentMedia, setCurrentMedia] = useState<Playback>()
  const noticeKey = JSON.stringify([item.id, episodeKey ?? requested])
  const lastNotice = useRef<string>(undefined)
  const [sourceNotice, setSourceNotice] = useState<string>()
  const cast = window.panda.cast
  const dlnaActive = useRef(false)
  const dlnaConnecting = useRef(false)
  const dlnaPosition = useRef<number | undefined>(undefined)
  const [casting, setCasting] = useState(false)
  const [airPlayFailed, setAirPlayFailed] = useState(false)
  const changeAirPlayAddress = useRef<(source: string, url?: string) => boolean>(undefined)
  const seekRevision = useRef(0)
  const pendingSwitch = useRef<AbortController | undefined>(undefined)
  const bufferScene = useRef<BufferScene>('playing')
  const playbackRules = useRef<PlaybackRuntimeRules | undefined>(undefined)
  const autoAdvanced = useRef(false)
  const mounted = useRef(true)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const idleFrame = useRef(0)
  const osdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const volumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const handoffTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const startupWatch = useRef<StartupWatchdog | null>(null)
  const [speed, setSpeed] = useState<Speed>(activeSpeed.current)
  const [videoFitMode, setVideoFitMode] = useState<VideoFitMode>(sessionPreferences.videoFitMode ?? 'contain')
  const [videoZoom, setVideoZoom] = useState(MIN_VIDEO_ZOOM)
  const [volume, setVolumeState] = useState(state.settings.volume)
  const [muted, setMuted] = useState(state.settings.muted)
  const [request, setRequest] = useState<{
    revision: number
    retry: boolean
    manualSelection?: boolean
    retainCurrent?: boolean
    userRetry?: boolean
    retryFailure?: 'probe' | 'stall'
    reason?: string
    from?: string
    quality?: Quality
    suggested?: boolean
    failedCandidates?: string[]
  }>({ revision: 0, retry: false, manualSelection })
  // 接受弱网降档只影响本集。手动选择在切换成功后才记入跨集偏好。
  const episodeQuality = useRef<Quality>(undefined)
  const quality = request.quality ?? episodeQuality.current ?? sessionPreferences.wantedQuality()
  const switchFailure = request.from ? extra.lineSwitchFailed : request.quality ? extra.qualitySwitchFailed : undefined
  const requestMetric = useRef<ReturnType<typeof beginPlaybackMetric> | undefined>(undefined)
  const seekMetric = useRef<ReturnType<typeof beginPlaybackMetric> | undefined>(undefined)
  const playback = useRemote(() => {
    // 离线文件由本地媒体事件接管，始终不给在线安装、竞速和故障切线流程传入片源。
    if (offline) return Promise.resolve(undefined)
    requestMetric.current?.('cancelled')
    const finish = beginPlaybackMetric(installed.current ? 'switch' : 'startup', { workId: item.id, episode: requested })
    requestMetric.current = finish
    const tryCooledLast = request.manualSelection && request.revision === 0
    const result = installed.current || request.revision > 0 || tryCooledLast ? window.panda.data.prepareSwitch(item.id, requested, {
      quality, episodeKey, from: request.from === AUTO_LINE ? undefined : request.from, automatic: request.from === AUTO_LINE,
      retry: request.retry, userRetry: request.retry && request.userRetry, failure: request.retry ? request.retryFailure : undefined,
      tryCooledLast, failedCandidates: request.failedCandidates,
    }) : window.panda.data.playback(item.id, requested, quality, episodeKey)
    return result.catch(error => { finish('failed'); throw error })
  }, [item.id, requested, episodeKey, request.revision], true, request.revision)
  const [lines, setLines] = useState<PlaySources>()
  const lineRequest = useRef<{ key: string; promise: Promise<PlaySources> } | undefined>(undefined)
  const [pendingLine, setPendingLine] = useState<string>()
  const [rejectedSwitch, setRejectedSwitch] = useState<{ revision: number; error: Error }>()
  const [resolveTries, setResolveTries] = useState(0)
  // The same cached error can recur in a later request. Track the request that triggered the retry.
  const [askedAgain, setAskedAgain] = useState<number | null>(null)
  const retryingRequest = askedAgain === request.revision
  // A failed manual choice is the viewer's answer, not a failure to ask again by itself.
  const manualFailed = Boolean(switchFailure && playback.error)
  const resolvingAgain = !manualFailed && Boolean(playback.error) && (retryingRequest || (!finalAnswer(playback.error) && resolveTries < RESOLVE_TRIES))
  useEffect(() => { sessionPreferences.observeDefaults(state.settings) }, [state.settings])
  useEffect(() => {
    if (offline) return
    let active = true
    void window.panda.data.playbackRules().then(value => { if (active) playbackRules.current = value }, () => {})
    return () => { active = false }
  }, [])
  useEffect(() => { setResolveTries(0); setPendingLine(undefined) }, [item.id, episode])
  useEffect(() => { if (playback.data) setResolveTries(0) }, [playback.data])
  useEffect(() => {
    if (!resolvingAgain || retryingRequest) return
    const timer = setTimeout(() => { setAskedAgain(request.revision); setResolveTries(value => value + 1); setRequest(value => ({ ...value, userRetry: false, retryFailure: undefined, revision: value.revision + 1 })) }, RESOLVE_AGAIN_MS)
    return () => clearTimeout(timer)
  }, [resolvingAgain, playback.error, request.revision, retryingRequest])
  const session = usePlaybackSession()
  const { sleep, setSleep } = session
  const stopAtEnd = Boolean(sleep && 'episodes' in sleep && sleep.episodes === 1)
  const suppressNext = stopAtEnd || Boolean(state.settings.loopEpisode)
  const [ignoreChapters, setIgnoreChapters] = useState(false)
  const keys = chapterKeys(item.id, currentMedia)
  const preset = state.chapterPresets?.[keys.chapterKey] ?? state.chapterPresets?.[keys.seriesKey]
  const [brightness, setBrightness] = useState<number>()
  const [toolsOpen, setToolsOpen] = useState(false)
  const [paused, setPaused] = useState(false)
  const [waiting, setWaiting] = useState(true)
  const [offlineFailed, setOfflineFailed] = useState(false)
  const [ready, setReady] = useState(false)
  const [time, setTime] = useState<ClockState>({ position: 0, duration: 0, buffered: [] })
  const refreshClock = useRef<(() => void) | undefined>(undefined)
  const [seekPreview, setSeekPreview] = useState<ScrubPoint & { dragging: boolean }>()
  const timelineDrag = seekPreview?.dragging ? seekPreview.position : null
  const [swipePreview, setSwipePreview] = useState<SwipePreview>()
  const dragPosition = swipePreview?.position ?? timelineDrag
  const [panelOpen, setPanelOpen] = useState(false)
  const platform = window.panda?.app.platform ?? 'win32'
  const mobile = isMobilePlatform(platform)
  const inlinePicker = (embedded && platform === 'android') || typeof WeakRef === 'undefined'
  const pickerButton = useRef<HTMLButtonElement>(null)
  const [danmuOpen, setDanmuOpen] = useState(false)
  const [danmuLoading, setDanmuLoading] = useState(false)
  const [danmuData, setDanmuData] = useState<DanmuFetchResult | null>(null)
  const [danmuKeyword, setDanmuKeyword] = useState('')
  const [danmuBlockInput, setDanmuBlockInput] = useState('')
  const [danmuQuery, setDanmuQuery] = useState<{ keyword?: string; candidateId?: string; revision: number }>({ revision: 0 })
  const [cancelled, setCancelled] = useState(false)
  const fullscreenView = useFullscreenLayout(fullscreen, fullscreenLayout)
  const showClock = fullscreenView && state.settings.fullscreenClock !== 'off'
  const locked = Boolean(fullscreen && fullscreenLocked)
  const [idle, setIdle] = useState(false)
  const [osd, setOsd] = useState<{ name: IconName; text: string } | null>(null)
  const [levels, setLevels] = useState<{ quality: Quality; index: number; bitrate: number }[]>([])
  const [actualQuality, setActualQuality] = useState<Quality | undefined>()
  const [rebuffers] = useState(() => new RebufferWindow())
  const [suggestQuality, setSuggestQuality] = useState(false)
  const clearSuggestion = () => {
    rebuffers.reset(true)
    setSuggestQuality(false)
  }
  // Until the optional source directory is opened, keep recovery optimistic. The
  // resolver already knows whether another candidate exists and must not lose its
  // chance to replace a slow source while the menu is still unloaded.
  const manualLineRequested = Boolean(request.from && request.from !== AUTO_LINE)
  const hasAlternative = lines
    ? !lines.manual && lines.list.length > 1
    : Boolean(currentMedia && !manualLineRequested)
  const bridgingActiveLine = Boolean(bridgeActive.current && sourceHealthy.current && activeSource.current && started.current && video.current)
  const upcoming = nextEpisode(item, episode)
  const hasNext = upcoming !== undefined
  const switchError = rejectedSwitch?.revision === request.revision ? rejectedSwitch.error : undefined
  const error = resolvingAgain || bridgingActiveLine || (manualFailed && sourceHealthy.current) ? null : offlineFailed || (switchError ?? playback.error)
  const busy = (!bridgingActiveLine && playback.loading) || waiting || (resolvingAgain && !bridgingActiveLine)
  const reconnecting = request.retry && !request.userRetry && handoffPending.current
  const hideControls = locked || toolsOpen || (idle && !error && (!busy || reconnecting) && !casting)
  // The native window and the controls change size in separate frames. Resume
  // the timeline at the actual media position once the new layout is ready.
  // While a finger owns the preview the live clock must not overwrite it.
  const suspendTimeline = hideControls || panelOpen || dragPosition !== null || (mobile && fullscreen !== fullscreenView)
  const switching = playback.loading || Boolean(pendingLine) || reconnecting
  const snapshot = { sleep, suppressNext, ignoreChapters, preset, item, episode, settings: state.settings, panelOpen, danmuOpen, dragPosition, error, cancelled, volume, muted, hasAlternative, fullscreen, locked, casting, switching, suspendTimeline, time }
  const latest = useRef(snapshot)
  latest.current = snapshot
  const [danmuLocal, setDanmuLocal] = useState<LocalDanmuSettings>(() => localDanmuFrom(state.settings))
  const danmuPending = useRef<Partial<Settings>>({})
  const danmuSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    if (danmuSaveTimer.current !== undefined || Object.keys(danmuPending.current).length) return
    const next = localDanmuFrom(state.settings)
    setDanmuLocal(current => sameLocalDanmu(current, next) ? current : next)
  }, [state.settings])
  useEffect(() => () => {
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = undefined
    const patch = danmuPending.current
    danmuPending.current = {}
    if (Object.keys(patch).length) void dispatch({ type: 'settings', patch }).catch(() => {})
  }, [dispatch])
  useEffect(() => {
    const v = video.current
    if (!v || suspendTimeline) return
    let raf = 0
    let timer = 0
    let nextPaint = 0
    let lastSecond = -1
    let lastRatio = -1
    // The screen bounds work in both orientations without measuring the newly revealed controls.
    const minStep = 0.5 / Math.max(1, Math.max(screen.width, screen.height) * devicePixelRatio)
    const sync = () => {
      if (latest.current.dragPosition !== null || !Number.isFinite(v.duration) || v.duration <= 0) return
      const position = v.currentTime || 0
      const ratio = clamp(position / v.duration, 0, 1)
      if (Math.abs(ratio - lastRatio) >= minStep) {
        lastRatio = ratio
        // Updating inherited properties on the whole bar also restyles every buffered range.
        if (seekFill.current) seekFill.current.style.transform = `scaleX(${ratio})`
        if (seekCursor.current) seekCursor.current.style.transform = `translateX(${ratio * 100}%)`
      }
      const second = Math.floor(position)
      if (second !== lastSecond && currentTimeLabel.current) {
        lastSecond = second
        const label = clock(position)
        if (currentTimeLabel.current.textContent !== label) currentTimeLabel.current.textContent = label
      }
    }
    const paint = (now: number) => {
      raf = 0
      if (v.paused || v.ended) return
      if (!v.seeking && now >= nextPaint) {
        sync()
        // Short clips move quickly. A feature-length video can take hundreds
        // of milliseconds to move half a pixel, even on a high-DPI screen.
        if (Number.isFinite(v.duration) && v.playbackRate > 0) {
          const stepMs = Math.min(250, 1000 * minStep * v.duration / v.playbackRate)
          if (stepMs > 50) {
            timer = window.setTimeout(() => { timer = 0; start() }, stepMs)
            return
          }
          nextPaint = now + (mobile ? 32 : 16)
        }
      }
      start()
    }
    const start = () => {
      if (!raf && !timer && !document.hidden) {
        raf = requestAnimationFrame(paint)
      }
    }
    const stop = () => {
      clearTimeout(timer)
      timer = nextPaint = 0
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
    }
    const onPause = () => { stop(); sync() }
    const onSeeked = () => sync()
    const onVisibility = () => {
      if (document.hidden) stop()
      else {
        sync()
        if (!v.paused && !v.ended && v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) start()
      }
    }
    v.addEventListener('waiting', stop)
    v.addEventListener('playing', start)
    v.addEventListener('pause', onPause)
    v.addEventListener('ended', onPause)
    v.addEventListener('seeked', onSeeked)
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
      v.removeEventListener('waiting', stop)
      v.removeEventListener('playing', start)
      v.removeEventListener('pause', onPause)
      v.removeEventListener('ended', onPause)
      v.removeEventListener('seeked', onSeeked)
    }
  }, [mobile, suspendTimeline])
  const danmuEnabled = danmuLocal.enabled
  const danmuOpacity = danmuLocal.opacity
  const danmuFontSize = danmuLocal.fontSize
  const danmuArea = danmuLocal.area
  const danmuSpeed = danmuLocal.speed
  const danmuColorMode = danmuLocal.colorMode
  const danmuBlockWords = danmuLocal.blockWords
  const mini = Boolean(embedded && !fullscreenView)
  const mobileWatch = embedded && mobile
  const mobileFullscreen = Boolean(mobileWatch && fullscreenView)
  const showExitFullscreen = fullscreen || mobileFullscreen
  const activeFullscreenGestures = mobileFullscreen && fullscreen && !locked
  const appleMobile = isAppleMobile(platform)
  const danmuOptions = useMemo(() => ({
    opacity: danmuOpacity,
    fontSize: danmuFontSize,
    area: danmuArea,
    speed: danmuSpeed,
    colorMode: danmuColorMode,
    blockWords: danmuBlockWords,
  }), [danmuOpacity, danmuFontSize, danmuArea, danmuSpeed, danmuColorMode, danmuBlockWords])
  const blockedDanmuCount = useMemo(() => countBlockedDanmu(danmuData?.comments ?? [], danmuBlockWords), [danmuData?.comments, danmuBlockWords])
  const episodeTitle = (item.danmuTitles ?? item.episodeTitles)?.[episode - 1]?.trim().slice(0, 120) || undefined
  const chapters = (source: Partial<Playback>, duration: number) => {
    const { preset, ignoreChapters } = latest.current
    if (ignoreChapters) return {}
    if (!preset || preset.intro + preset.outro >= duration) return source
    return { intro: preset.intro ? { start: 0, end: preset.intro } : source.intro,
      outro: preset.outro ? duration - preset.outro : source.outro }
  }
  const marks = chapters(currentMedia ?? {}, time.duration)
  const end = endPosition(marks, time.duration, state.settings)
  const upNext = !casting && !suppressNext && time.duration > 0 ? upNextSeconds(time.position, end, { hasNext, autoNext: state.settings.autoNext, cancelled }) : null
  const choices = levels.length > 1 ? QUALITIES.filter(q => levels.some(level => level.quality === q)) : currentMedia?.qualities ?? []
  const level = muted ? 0 : volume
  const bar = state.settings.statusBar ?? 'controls'
  const showStatus = bar === 'visible' || bar === 'top' || (bar === 'controls' && !hideControls)
  const playingHere = ready && !paused && !busy && !error && !casting
  const automaticPip = !offline && state.settings.pipMode === 'auto' && playingHere
  useEffect(() => {
    if (!mobile) return
    const presentation = { playing: playingHere, status: showStatus, navigation: bar === 'visible',
      autoPip: automaticPip, brightness: brightness ?? -1 }
    void window.panda.window.setPresentation?.(presentation).catch(error => notify(errorText(error)))
  }, [mobile, playingHere, showStatus, bar, automaticPip, brightness, notify])
  useEffect(() => () => {
    void window.panda.window.setPresentation?.({ playing: false, status: false, navigation: false, autoPip: false, brightness: -1 })
      .catch(error => notify(errorText(error)))
  }, [notify])

  const cancelIdle = () => {
    clearTimeout(idleTimer.current)
    if (idleFrame.current) cancelAnimationFrame(idleFrame.current)
    idleFrame.current = 0
  }
  const wake = () => {
    clearTimeout(idleTimer.current)
    if (!mounted.current || latest.current.locked) return
    setIdle(false)
    if (idleFrame.current || latest.current.casting) return
    // WebKit can start playback and run timers before painting the player.
    // Give viewers the whole interaction window from the first visible frame.
    idleFrame.current = requestAnimationFrame(() => {
      idleFrame.current = 0
      if (latest.current.locked || latest.current.casting || video.current?.paused) return
      idleTimer.current = setTimeout(() => {
        const current = latest.current
        if (video.current?.paused || current.locked || current.casting || current.error || current.panelOpen || current.danmuOpen) return
        const hovered = !mobile && root.current?.querySelector('.player__top:hover, .player__bottom:hover, .danmu-pop:hover, :focus-visible')
        if (hovered || video.current?.seeking || current.dragPosition !== null || document.querySelector('.menu, .cast-dialog, .line-sheet')) wake()
        else setIdle(true)
      }, PLAYER_IDLE_MS)
    })
  }
  const showOsd = (name: IconName, text: string) => {
    setOsd({ name, text }); clearTimeout(osdTimer.current)
    osdTimer.current = setTimeout(() => setOsd(null), OSD_MS)
  }
  // Timestamp the movement, not a later background, close or unmount flush.
  const observeProgress = (position: number) => {
    // Late catalogues can renumber the playing issue without reattaching the video.
    const currentEpisode = latest.current.episode
    const previous = observedProgress.current
    if (previous?.episode !== currentEpisode || previous.position !== position) {
      observedProgress.current = { episode: currentEpisode, position, at: Date.now() }
    }
  }
  const save = async (v = video.current, positionOverride?: number) => {
    if (!v || !started.current) return
    const current = latest.current
    if (offline) {
      if (v.error) return
      savingAt.current = performance.now()
      try {
        const position = v.ended ? v.duration : v.currentTime
        await saveOfflinePosition(window.panda.offline, offline.key, position, v.duration, current.settings.privateMode)
      } catch { if (mounted.current) notify('无法保存离线播放进度') }
      return
    }
    if (current.settings.privateMode) return
    const position = dlnaPosition.current ?? positionOverride ?? v.currentTime
    if (!v.paused || v.ended) observeProgress(position)
    const observed = observedProgress.current
    if (!observed || observed.episode !== current.episode) return
    const entry = playbackHistory(item.id, current.episode, position, v.duration, nextEpisode(current.item, current.episode), observed.at, current.item.episodeKeys)
    if (!entry) return
    if (episodeKey && entry.episode === current.episode) entry.episodeKey = episodeKey
    entry.catalogue = catalogueHint(item)
    savingAt.current = performance.now()
    const watched = current.item.episodes ? playbackHistory(item.id, current.episode, position, v.duration, false, observed.at, current.item.episodeKeys) : null
    if (watched && episodeKey) watched.episodeKey = episodeKey
    try {
      const saved = await dispatch({ type: 'history:record', entry, watched: watched ?? undefined })
      return saved.history.find(row => row.id === entry.id)?.at === entry.at
    }
    catch (error) { if (mounted.current) notify(errorText(error)) }
  }
  const saveVolume = async () => {
    clearTimeout(volumeTimer.current)
    if (offline) return
    const current = latest.current
    if (current.settings.volume === current.volume && current.settings.muted === current.muted) return
    try { await dispatch({ type: 'settings', patch: { volume: latest.current.volume, muted: latest.current.muted } }) }
    catch (error) { notify(errorText(error)) }
  }
  const setVolume = (next: number, show = false, mute = false) => {
    const value = clamp(next)
    latest.current.volume = value; latest.current.muted = mute
    setVolumeState(value); setMuted(mute)
    if (video.current) { video.current.volume = value; video.current.muted = installed.current?.frame.active || mute }
    clearTimeout(volumeTimer.current)
    volumeTimer.current = setTimeout(() => void saveVolume(), 200)
    if (show) showOsd(volumeIcon(value, mute), Math.round((mute ? 0 : value) * 100) + '%')
    wake()
  }
  const mute = () => {
    const current = latest.current
    const off = !current.muted && current.volume > 0
    const value = current.volume === 0 && !off ? UNMUTE_VOLUME : current.volume
    setVolume(value, false, off)
    showOsd(volumeIcon(value, off), off ? t.player.mute : Math.round(value * 100) + '%')
  }
  /** Keeps a frame from the source that is playing, to align the next one against. */
  const captureFrame = (v = video.current) => {
    const source = activeSource.current
    if (!v || !source || !sourceHealthy.current) return
    const position = v.currentTime
    const previous = lastFrame.current
    lastFrame.current = sampler.sample(v).then(frame => frame.valid ? { source, position, frame } : previous)
  }
  const seekTo = (seconds: number) => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const v = video.current
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return
    captureFrame(v)
    seekRevision.current++
    seekMetric.current?.('cancelled')
    if (!offline) seekMetric.current = beginPlaybackMetric('seek', { workId: item.id, episode, sourceKey: activeSource.current?.sourceKey })
    // A seek can arrive after metadata but before the candidate has shown its first frame.
    const position = clamp(seconds, 0, v.duration)
    observeProgress(position)
    const media = installed.current
    if (media) { media.targetPosition = position; media.positionTries = 0 }
    v.currentTime = position
    const offset = media && media.source !== activeSource.current ? media.offset : 0
    retryPosition.current = Math.max(0, position - offset)
    setTime(value => ({ ...value, position }))
    autoAdvanced.current = false
    wake()
  }
  const play = () => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const v = video.current
    if (!v || error) return
    if (!ready) {
      playRequested.current = !playRequested.current
      setPaused(!playRequested.current)
      startupWatch.current?.setEnabled(playRequested.current)
      if (!playRequested.current) v.pause()
      wake()
      return
    }
    if (v.ended) {
      setCancelled(false)
      seekTo(0)
    }
    if (v.paused || installed.current?.frame.active) {
      playRequested.current = true
      installed.current?.frame.cancel(true)
      const fail = failCurrent.current
      void v.play().catch(reason => {
        if (reason.name !== 'NotAllowedError' && reason.name !== 'AbortError') fail?.()
      })
    } else {
      playRequested.current = false
      v.pause()
      if (started.current && !v.seeking) observeProgress(v.currentTime)
    }
    wake()
  }
  const startCast = (position: number) => {
    dlnaActive.current = true
    dlnaPosition.current = position
    setCasting(true)
    playRequested.current = false
    video.current?.pause()
    wake()
  }
  const endCast = (position: number) => {
    dlnaActive.current = false
    dlnaConnecting.current = false
    dlnaPosition.current = undefined
    if (!mounted.current) return
    setCasting(false)
    seekTo(position)
    void save(video.current, position)
  }
  const handoffPlayback = async () => {
    if (!window.panda.syncHistory || !video.current || !started.current) return
    if (!video.current.paused) play()
    try {
        if (!await save()) return notify('未能保存当前进度，已停止接力')
      const result = await window.panda.syncHistory()
      notify(result.synced ? '进度已发送，请在配对设备的观看历史中继续' : '未找到配对设备，请检查两端设置')
    } catch { notify(extra.historyError) }
  }
  const advanceEpisode = (manual: boolean) => {
    if (dlnaActive.current || dlnaConnecting.current) return
    const current = latest.current
    const target = nextEpisode(current.item, current.episode)
    if (target === undefined || autoAdvanced.current) return
    autoAdvanced.current = true
    void save()
    const nextKey = current.item.episodeKeys?.[target - 1]
    if (onSelectEpisode) onSelectEpisode(target, nextKey, manual)
    else go(episodePath(item.id, target, nextKey), { replace: true })
  }
  const next = () => advanceEpisode(true)
  // Where the next source takes over: where this one got to, or where it was meant to start
  // when it never showed a picture.
  const keepPosition = () => {
    const v = video.current
    if (v && sourceHealthy.current) retryPosition.current = v.currentTime
  }
  // An automatic retry after a real failure is not spending a switch budget: every line
  // address still has to be tried. Only the preventive low-buffer switch is rate-limited.
  const retry = (automatic = false, reason = '手动重试', failure?: 'probe' | 'stall', failed?: Playback) => {
    clearSuggestion()
    setPendingLine(undefined)
    if (!automatic) failedCandidates.current.clear()
    // A second failure before sustained progress excludes the address. On the
    // first one let the resolver refresh the original line before falling back.
    const reconnect = failed?.candidateId && failure && (started.current || failed.drpy) && !failedCandidates.current.has(failed.candidateId)
    if (failed?.candidateId) failedCandidates.current.add(failed.candidateId)
    pendingSwitch.current?.abort()
    keepPosition()
    void save()
    const canBridge = Boolean(sourceHealthy.current && activeSource.current && started.current && video.current && video.current.readyState >= 2)
    // A failed candidate may have no decoded frames. Keep the snapshot from the last good line.
    handoffPending.current ||= Boolean(started.current && video.current && video.current.readyState >= 2)
    bridgeActive.current = canBridge
    setWaiting(!canBridge); setReady(canBridge)
    if (!automatic) setIdle(false)
    if (!automatic) setResolveTries(0)
    const rejected = failed?.candidateId ? [...failedCandidates.current].filter(id => !reconnect || id !== failed.candidateId) : undefined
    setRequest(value => ({ revision: value.revision + 1, retry: true, retainCurrent: automatic && canBridge && !failed,
      userRetry: !automatic, retryFailure: failure, failedCandidates: rejected, reason }))
  }
  const requestSwitch = (choice: { from: string } | { quality: Quality; suggested: boolean }, reason: string) => {
    clearSuggestion()
    failedCandidates.current.clear()
    pendingSwitch.current?.abort()
    bufferSamples.current = []
    keepPosition()
    void save()
    if (sourceHealthy.current && video.current) playRequested.current = !video.current.paused
    const canBridge = Boolean(sourceHealthy.current && activeSource.current && started.current && video.current && video.current.readyState >= 2)
    handoffPending.current = canBridge
    bridgeActive.current = canBridge
    setWaiting(!canBridge); setReady(canBridge); setIdle(false)
    setResolveTries(0)
    setPendingLine('from' in choice ? choice.from : undefined)
    setRequest(value => ({ revision: value.revision + 1, retry: false, reason, ...choice }))
  }
  const changeLine = (key: string) => {
    const selected = lines?.manual ? lines.current : AUTO_LINE
    if ((key === selected && !error && !pendingLine) || key === pendingLine) return
    requestSwitch({ from: key }, key === AUTO_LINE ? '手动恢复自动选线' : '手动切换线路')
  }
  const changeQuality = (value: Quality, suggested = false) => {
    const target = qualityLevelIndex(levels, value)
    if (hls.current && target !== undefined && levels.length > 1) {
      // The attached master already offers this level. Resolving again would
      // discard the buffer and interrupt an unrelated line switch.
      clearSuggestion()
      hls.current.currentLevel = target
      hls.current.autoLevelCapping = target
      episodeQuality.current = value
      if (!suggested) sessionPreferences.quality = value
      return
    }
    requestSwitch({ quality: value, suggested }, suggested ? '卡顿后降低清晰度' : '切换清晰度')
  }
  const changeSpeed = (value: Speed) => {
    if (!offline) {
      sessionPreferences.speed = value
      sessionPreferences.activeSpeed = value
    }
    requestedSpeed.current = value
    activeSpeed.current = value
    setSpeed(value)
    if (video.current) { video.current.defaultPlaybackRate = value; video.current.playbackRate = value }
  }
  const toggleFullscreen = () => {
    void window.panda.window.fullscreen(!showExitFullscreen).catch(error => notify(errorText(error)))
  }
  const setLocked = (value: boolean) => {
    void window.panda.window.setFullscreenLocked?.(value).catch(error => notify(errorText(error)))
  }
  const flushDanmuSettings = () => {
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = undefined
    const patch = danmuPending.current
    danmuPending.current = {}
    if (Object.keys(patch).length) {
      void dispatch({ type: 'settings', patch }).catch(error => { if (mounted.current) notify(errorText(error)) })
    }
  }
  const updateDanmuSetting = (patch: Partial<Settings>) => {
    setDanmuLocal(current => mergeLocalDanmu(current, patch))
    danmuPending.current = { ...danmuPending.current, ...patch }
    clearTimeout(danmuSaveTimer.current)
    danmuSaveTimer.current = setTimeout(() => {
      danmuSaveTimer.current = undefined
      flushDanmuSettings()
    }, 300)
  }
  const addDanmuBlockWords = (raw: string) => {
    const incoming = raw
      .split(/[,，\n]+/)
      .map(part => part.trim().slice(0, DANMU_MAX_BLOCK_WORD_LENGTH))
      .filter(Boolean)
    if (!incoming.length) return
    const next = [...danmuBlockWords]
    const seen = new Set(next.map(w => w.toLowerCase()))
    let overflow = false
    for (const word of incoming) {
      const key = word.toLowerCase()
      if (seen.has(key)) continue
      if (next.length >= DANMU_MAX_BLOCK_WORDS) { overflow = true; break }
      seen.add(key)
      next.push(word)
    }
    if (overflow) notify(fmt(extra.danmuBlockLimit, { n: DANMU_MAX_BLOCK_WORDS }))
    if (next.length !== danmuBlockWords.length) updateDanmuSetting({ danmuBlockWords: next })
    setDanmuBlockInput('')
  }
  const removeDanmuBlockWord = (word: string) => {
    const target = word.toLowerCase()
    updateDanmuSetting({ danmuBlockWords: danmuBlockWords.filter(w => w.toLowerCase() !== target) })
  }
  const clearDanmuBlockWords = () => {
    if (danmuBlockWords.length) updateDanmuSetting({ danmuBlockWords: [] })
  }
  const toggleDanmu = () => {
    if (offline) return
    const nextEnabled = !danmuEnabled
    updateDanmuSetting({ danmuEnabled: nextEnabled })
    showOsd('subtitles', nextEnabled ? extra.danmuOn : extra.danmuOff)
    if (!nextEnabled) {
      setDanmuOpen(false)
      setDanmuQuery(query => ({ ...query, revision: 0 }))
    }
    wake()
  }
  const leave = () => {
    if (offline) {
      if (latest.current.fullscreen) toggleFullscreen()
      else offline.close()
      return
    }
    if (embedded && dismissBackLayer()) return
    if (embedded && latest.current.fullscreen) {
      void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
      return
    }
    pendingSwitch.current?.abort()
    void window.panda.danmu?.cancel('player').catch(() => {})
    void save()
    void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
    back(embedded ? '/' : '/detail/' + item.id)
  }
  const webkit = video.current as (HTMLVideoElement & {
    webkitSupportsPresentationMode?(mode: string): boolean
    webkitSetPresentationMode?(mode: string): void
    webkitPresentationMode?: string
  }) | null
  const canPip = !offline && !casting && state.settings.pipMode !== 'off' && (window.panda.window.enterPip ||
    document.pictureInPictureEnabled || webkit?.webkitSupportsPresentationMode?.('picture-in-picture'))
  const pip = async () => {
    if (!ready || !canPip || dlnaConnecting.current) return
    try {
      if (window.panda.window.enterPip) await window.panda.window.enterPip()
      else if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else if (video.current && document.pictureInPictureEnabled) await video.current.requestPictureInPicture()
      else webkit?.webkitSetPresentationMode?.(webkit.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture')
    } catch { notify(extra.unavailable) }
  }
  const controls = useRef({ save, saveVolume, play, seekTo, mute, next, leave, toggleFullscreen, toggleDanmu, setVolume, wake })
  controls.current = { save, saveVolume, play, seekTo, mute, next, leave, toggleFullscreen, toggleDanmu, setVolume, wake }

  useEffect(function watchOfflineVideo() {
    const v = video.current
    if (!offline || !v) return
    const key = offline.key
    let closed = false
    let initialized = false
    let savedPosition: number | undefined
    // Suspense 提交前，本地文件就可能完成预加载。先拿到已挂载的元素并订阅，再设置 src。
    function loadOffline() {
      if (closed || initialized || !v || v.readyState < HTMLMediaElement.HAVE_METADATA) return
      if (!Number.isFinite(v.duration) || v.duration <= 0) return failOffline()
      initialized = true
      v.playbackRate = activeSpeed.current
      const resume = offlinePosition(savedPosition, v.duration, latest.current.settings.privateMode)
      // 恢复尚未完成时，后台或退出回调读取到的 0 秒不能覆盖上次断点。
      started.current = !resume
      if (resume) v.currentTime = resume
      setReady(true)
      setWaiting(false)
      setPaused(v.paused)
      refreshOffline()
    }
    // 列表行是上次刷新时的快照。重新打开要排在上一次退出保存之后，队列刷新不重新挂载视频。
    async function attach(element: HTMLVideoElement) {
      const rows = await window.panda.offline!.list()
      if (closed) return
      const row = rows.find(entry => entry.key === key)
      const url = row && offlineSource(row)
      if (!url) return failOffline()
      savedPosition = row.position
      element.volume = latest.current.volume
      element.muted = latest.current.muted
      element.defaultPlaybackRate = activeSpeed.current
      element.addEventListener('loadedmetadata', loadOffline)
      element.addEventListener('canplay', loadOffline)
      element.src = url
      element.load()
      loadOffline()
      if (playRequested.current) await element.play()
    }
    void attach(v).catch(error => {
      if (closed || error.name === 'AbortError') return
      if (error.name === 'NotAllowedError') setPaused(true)
      else failOffline()
    })
    // 小窗可以在播放过程中重新启动，两个方向都要暂停另一端。
    const pauseForFloat = (event: Event) => {
      const target = event.target
      if (target instanceof HTMLVideoElement && !target.paused && target.closest('.watch-float')) v.pause()
    }
    document.addEventListener('play', pauseForFloat, true)
    return function releaseOfflineVideo() {
      closed = true
      v.removeEventListener('loadedmetadata', loadOffline)
      v.removeEventListener('canplay', loadOffline)
      document.removeEventListener('play', pauseForFloat, true)
      void controls.current.save(v)
      started.current = false
      v.pause()
      v.removeAttribute('src')
      v.load()
      if (latest.current.fullscreen) void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
    }
  }, [offline?.key])

  const refreshOffline = () => {
    const v = video.current
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return
    setTime({ position: v.currentTime, duration: v.duration, buffered: bufferedRanges(v.buffered, v.duration) })
  }
  const failOffline = () => {
    setOfflineFailed(true)
    setWaiting(false)
    setReady(false)
    setIdle(false)
  }
  const offlineEvents = offline && {
    'aria-label': offline.title,
    onError: failOffline,
    onPlay: () => {
      if (video.current?.paused) return
      offline.onPlay()
      setPaused(false)
      wake()
    },
    onPlaying: () => setWaiting(false),
    onCanPlay: () => setWaiting(false),
    onWaiting: () => setWaiting(true),
    onPause: () => {
      if (!video.current?.paused) return
      setPaused(true)
      setWaiting(false)
      refreshOffline()
      wake()
      void save()
    },
    onEnded: () => { refreshOffline(); void save() },
    onSeeked: () => {
      started.current = true
      setWaiting(false)
      refreshOffline()
      void save()
    },
    onTimeUpdate: () => {
      if (video.current?.seeking) return
      if (!latest.current.suspendTimeline) refreshOffline()
      if (performance.now() - savingAt.current >= HISTORY_SAVE_SECONDS * 1000) void save()
    },
  }

  useEffect(() => {
    if (!sleep || !('until' in sleep) || casting) return
    const remaining = sleep.until - Date.now()
    const remind = setTimeout(() => {
      notify('将在 30 秒内停止播放', { label: '延长 15 分钟', onClick: () => setSleep({ until: sleep.until + 900000 }) })
    }, Math.max(0, remaining - 30000))
    const stop = setTimeout(() => {
      playRequested.current = false
      startupWatch.current?.setEnabled(false)
      video.current?.pause()
      setPaused(true)
      void controls.current.save()
      setSleep()
      notify('定时播放已结束')
    }, Math.max(0, remaining))
    return () => { clearTimeout(remind); clearTimeout(stop) }
  }, [sleep, casting, notify, setSleep])

  useEffect(() => {
    const media = navigator.mediaSession
    if (!media || casting) return
    const actions: MediaSessionAction[] = []
    const bind = (action: MediaSessionAction, run: () => void) => {
      try { media.setActionHandler(action, run); actions.push(action) }
      catch { /* 不同 WebView 支持的媒体键不同。 */ }
    }
    bind('play', () => { if (video.current?.paused) controls.current.play() })
    bind('pause', () => { if (!video.current?.paused) controls.current.play() })
    if (hasNext) bind('nexttrack', () => controls.current.next())
    // Chromium 的自动画中画动作比当前 lib.dom 的类型定义更新，旧 WebView 会拒绝注册。
    if (automaticPip && !window.panda.window.enterPip) bind('enterpictureinpicture' as MediaSessionAction, () => void pip())
    return () => { for (const action of actions) media.setActionHandler(action, null) }
  }, [casting, hasNext, automaticPip])

  useEffect(() => {
    if (!mobile || state.settings.backgroundAudio || casting) return
    let timer: ReturnType<typeof setTimeout>
    const hide = () => {
      clearTimeout(timer)
      if (document.hidden) timer = setTimeout(() => {
        if (!document.hidden || document.pictureInPictureElement || document.documentElement.hasAttribute('data-system-pip')) return
        if (webkit?.webkitPresentationMode === 'picture-in-picture') return
        playRequested.current = false
        video.current?.pause()
      }, 500)
    }
    document.addEventListener('visibilitychange', hide)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', hide) }
  }, [mobile, state.settings.backgroundAudio, casting, ready])

  useEffect(() => {
    if (!playback.error || resolvingAgain) return
    if (notifiedSwitchFailure.current === request.revision) return
    if (!bridgingActiveLine && !switchFailure) return
    notifiedSwitchFailure.current = request.revision
    handoffPending.current = false
    bridgeActive.current = false
    setPendingLine(undefined)
    setWaiting(false)
    if (!sourceHealthy.current) return
    setReady(true)
    if (switchFailure) notify(switchFailure)
  }, [bridgingActiveLine, playback.error, resolvingAgain, switchFailure, request.revision, notify])

  const endTimelineDrag = () => {
    const pointer = seekDrag.current?.id
    seekDrag.current = undefined
    if (pointer !== undefined && seekBar.current?.hasPointerCapture?.(pointer)) {
      seekBar.current.releasePointerCapture(pointer)
    }
    if (seekDragFrame.current) cancelAnimationFrame(seekDragFrame.current)
    seekDragFrame.current = 0
    seekDragPending.current = null
    setSeekPreview(undefined)
  }

  useEffect(() => {
    mounted.current = true
    const playerRoot = root.current
    const removeFlush = window.panda.app.onBeforeClose(async () => { await controls.current.save(); await controls.current.saveVolume() })
    let lastXY = ''
    const move = (event: globalThis.PointerEvent) => {
      if (mobile && event.pointerType !== 'mouse') return
      const xy = event.clientX + ':' + event.clientY
      if (xy !== lastXY) { lastXY = xy; controls.current.wake() }
    }
    const keyboard = (event: KeyboardEvent) => {
      if (latest.current.locked) {
        if (event.key === 'Escape') {
          event.preventDefault()
          dismissBackLayer()
        }
        return
      }
      if (playerRoot?.closest('.watch-float')) return
      if (document.querySelector('.play-tools') || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || latest.current.panelOpen || document.querySelector('.menu[data-open], .cast-dialog, .episode-sheet, .line-sheet')) return
      const target = event.target as HTMLElement
      if (event.key !== 'Escape' && target.closest('.danmu-pop')) return
      const onSlider = Boolean(target.closest('.slider'))
      if (!onSlider && target.matches('input,textarea,[contenteditable=true]') && !(event.key === 'Escape' && latest.current.danmuOpen)) return
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
      if (key !== 'Escape' && (dlnaActive.current || dlnaConnecting.current || (latest.current.casting && ![' ', 'k', 'ArrowLeft', 'ArrowRight'].includes(key)))) return
      if (key === ' ' && target.closest('button,a')) return
      if (event.repeat && [' ', 'k', 'm', 'd', 'f', 'n', 'Escape'].includes(key)) {
        event.preventDefault()
        return
      }
      const actions = controls.current
      actions.wake()
      if (key === ' ' || key === 'k') actions.play()
      else if (onSlider && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return
      else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const forward = key === 'ArrowRight'
        actions.seekTo((video.current?.currentTime ?? 0) + (forward ? 1 : -1) * SEEK_STEP_SECONDS)
        showOsd(forward ? 'forward' : 'rewind', fmt(t.player.seconds, { n: SEEK_STEP_SECONDS }))
      } else if (key === 'ArrowUp' || key === 'ArrowDown') actions.setVolume((latest.current.muted ? 0 : latest.current.volume) + (key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP), true)
      else if (key === 'm') actions.mute()
      else if (key === 'd') actions.toggleDanmu()
      else if (key === 'f') actions.toggleFullscreen()
      else if (key === 'n') actions.next()
      else if (key === 'Escape') {
        if (latest.current.danmuOpen) {
          setDanmuOpen(false)
          playerRoot?.querySelector<HTMLButtonElement>('.player__danmu-cfg')?.focus({ preventScroll: true })
          event.preventDefault()
          return
        }
        void window.panda.window.getState().then(value => {
          if (!value.fullscreen) actions.leave()
          else return window.panda.window.fullscreen(false)
        }).catch(error => notify(errorText(error)))
      }
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', keyboard)
    // A release after a window switch or rotation belongs to the old timeline.
    window.addEventListener('blur', endTimelineDrag)
    window.addEventListener('resize', endTimelineDrag)
    window.addEventListener('pagehide', endTimelineDrag)
    document.addEventListener('visibilitychange', endTimelineDrag)
    playerRoot?.addEventListener('pointermove', move)
    controls.current.wake()
    return () => {
      mounted.current = false
      removeFlush()
      document.removeEventListener('keydown', keyboard)
      window.removeEventListener('blur', endTimelineDrag)
      window.removeEventListener('resize', endTimelineDrag)
      window.removeEventListener('pagehide', endTimelineDrag)
      document.removeEventListener('visibilitychange', endTimelineDrag)
      playerRoot?.removeEventListener('pointermove', move)
      if (seekDragFrame.current) cancelAnimationFrame(seekDragFrame.current)
      cancelIdle()
      clearTimeout(osdTimer.current); clearTimeout(volumeTimer.current); clearTimeout(handoffTimer.current)
      void controls.current.saveVolume()
      if (!embedded && !location.hash.startsWith('#/play/')) void window.panda.window.fullscreen(false)
    }
  }, [])

  useBackHandler(fullscreen && (!mobileWatch || Boolean(offline)), () => {
    void window.panda.window.fullscreen(false).catch(error => notify(errorText(error)))
  })
  useBackHandler(toolsOpen, () => { setToolsOpen(false); wake() })
  useBackHandler(danmuOpen, () => setDanmuOpen(false))
  useBackHandler(panelOpen, () => setPanelOpen(false))

  useEffect(() => {
    if (!panelOpen || !inlinePicker) return
    const current = panel.current?.querySelector<HTMLElement>('[data-current]') ?? panelClose.current
    current?.focus({ preventScroll: true })
    return () => pickerButton.current?.focus({ preventScroll: true })
  }, [panelOpen, inlinePicker])

  useEffect(() => {
    if (casting) {
      setDanmuOpen(false)
      setSourceNotice(undefined)
    }
    // Give the controls their full timeout after a slow rotation or CSS fallback.
    wake()
  }, [panelOpen, danmuOpen, casting, fullscreen, fullscreenView, locked])

  useEffect(() => {
    if (!suspendTimeline) refreshClock.current?.()
  }, [suspendTimeline])

  useEffect(() => {
    setDanmuData(null)
    setDanmuKeyword('')
    setDanmuQuery({ revision: 0 })
  }, [item.id, episode, episodeTitle])

  useEffect(() => {
    if (offline) return
    if ((!danmuEnabled && !danmuQuery.revision) || !window.panda?.danmu) {
      setDanmuLoading(false)
      void window.panda?.danmu?.cancel('player').catch(() => {})
      return
    }
    let active = true
    setDanmuLoading(true)
    void window.panda.danmu.fetch({
      id: item.id,
      episode,
      episodeTitle,
      keyword: danmuQuery.keyword,
      candidateId: danmuQuery.candidateId,
      requestKey: 'player',
    }).then(result => {
      if (active) setDanmuData(result)
    }, () => {
      if (active) setDanmuData({ comments: [], candidates: [], totalRaw: 0 })
    }).finally(() => {
      if (active) setDanmuLoading(false)
    })
    return () => {
      active = false
      void window.panda?.danmu?.cancel('player').catch(() => {})
    }
  }, [danmuEnabled, item.id, episode, episodeTitle, danmuQuery.keyword, danmuQuery.candidateId, danmuQuery.revision])

  useEffect(() => () => {
    pendingSwitch.current?.abort()
    detachMedia.current?.()
    detachMedia.current = undefined
    installed.current = undefined
    activeSource.current = null
    sampler.dispose()
  }, [])

  useEffect(() => {
    const v = video.current
    const source = playback.data
    if (!v || !source || playback.loading || playback.error || source === installed.current?.source) return
    const controller = new AbortController()
    pendingSwitch.current = controller
    const { signal } = controller
    const initialize = async () => {
      const nativeHls = appleMobile && Boolean(v.canPlayType('application/vnd.apple.mpegurl'))
      const origin = activeSource.current
      const fromKey = origin?.sourceKey
      const originAttached = origin === installed.current?.source
      let offset = 0
      // A dead source can keep its clock but no longer seek: align against the last frame it
      // actually decoded. A source that never showed a picture has no anchor to check.
      if (origin && fromKey && source.sourceKey && fromKey !== source.sourceKey) {
        const rules = playbackRules.current ?? await window.panda.data.playbackRules()
        // A manual switch to or from the built-in DRPY route, or between built-in
        // routes, trusts matching durations when frame verification finds no match.
        // Imported third-party routes otherwise rejected every switch between
        // different encodes of the same episode.
        const manualBuiltin = Boolean(pendingLine && request.from === pendingLine && originAttached &&
          (source.builtinDrpy || origin.builtinDrpy || (source.builtIn && origin.builtIn)))
        const measuredFrom = originAttached && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined
        const fromDuration = measuredFrom ?? origin.duration
        const endpoint = (sourceKey: string, duration: number | undefined, declared: Playback['durationSource'], fingerprint?: string) => {
          const measured = duration !== undefined && Number.isFinite(duration) && duration > 0
          const durationSource: 'hls-extinf' | 'mp4-moov' | 'media-element' | 'missing' =
            measured && (declared === 'hls-extinf' || declared === 'mp4-moov') ? declared
              : measured ? 'media-element' : 'missing'
          return { sourceKey, ...(measured ? { duration } : {}), durationSource, fingerprint }
        }
        const from = endpoint(fromKey, fromDuration, origin.durationSource, origin.manifestFingerprint)
        const manualSwitch = Boolean(pendingLine && request.from === pendingLine && originAttached)
        // A seek during frame verification invalidates the old anchor. The old media
        // stays attached and retains its clock, event handlers and playback intent.
        alignment: for (;;) {
          checkAbort(signal)
          const revision = seekRevision.current
          // A paused seek can wait forever on the old line. Match its last
          // decoded frame at that frame's time, then resume at the requested
          // playhead below. Never sample a frame from a different source.
          const saved = !sourceHealthy.current || (v.seeking && v.paused) ? await lastFrame.current : undefined
          checkAbort(signal)
          if (revision !== seekRevision.current) continue alignment
          const anchor = saved?.source === origin && (!sourceHealthy.current || v.seeking) ? saved : undefined
          if (!anchor && v.seeking && sourceHealthy.current) {
            await waitForSeek(v, signal, START_MS)
            continue alignment
          }
          const position = anchor?.position ?? (originAttached ? v.currentTime : retryPosition.current ?? 0)
          const input = {
            workId: item.id, episode, position,
            from,
            to: endpoint(source.sourceKey, source.duration, source.durationSource, source.manifestFingerprint),
            capability: 'frames' as const,
            elapsedMs: 0,
          }
          let verdict = await window.panda.data.align(input)
          checkAbort(signal)
          if (revision !== seekRevision.current) continue alignment
          let decodedDuration: number | undefined
          while (verdict.candidateOffsets?.length) {
            const samplePosition = anchor?.position ?? v.currentTime
            const frame = anchor?.frame ?? (originAttached ? await sampler.sample(v) : undefined)
            checkAbort(signal)
            if (revision !== seekRevision.current) continue alignment
            if (!frame || (!frame.valid && !manualBuiltin)) throw new Error('frames-unavailable')
            const measured = await scorePlaybackOffsets(source, samplePosition,
              verdict.candidateOffsets.slice(0, rules.alignment.sampleLimit), frame, rules.alignment.frameBudgetMs, START_MS, signal, nativeHls,
              rules.alignment.similarityThreshold, sampler.sample)
            checkAbort(signal)
            if (revision !== seekRevision.current) continue alignment
            decodedDuration = measured.decodedDuration
            // Always judge the decoded MP4 duration, even if the two cuts share an identical intro.
            const learnedDuration = input.to.duration === undefined && from.duration !== undefined &&
              decodedDuration !== undefined && Number.isFinite(decodedDuration) && decodedDuration > 0
            const retryWithOffsets = learnedDuration && decodedDuration !== from.duration
            if (learnedDuration) input.to = endpoint(source.sourceKey, decodedDuration, 'media-element', source.manifestFingerprint)
            verdict = await window.panda.data.align({ ...input, position: samplePosition, samples: measured.samples, elapsedMs: measured.elapsedMs },
              retryWithOffsets ? 'probe' : manualSwitch ? 'manual' : undefined)
            checkAbort(signal)
            if (revision !== seekRevision.current) continue alignment
            if (!retryWithOffsets || verdict.reason !== 'no-match') break
          }
          // An explicit line switch keeps the clock when the rules judged both durations
          // consistent but frame samples found no match (watermarks, inserted ads or
          // re-encoded cuts). Different-length cuts still fail the duration judge.
          const accepted = manualSwitchOffset(verdict, manualBuiltin, manualSwitch, fromDuration, decodedDuration, rules.alignment)
          recordPlaybackMetric({ stage: 'alignment', outcome: accepted !== undefined ? 'ready' : 'rejected',
            at: Date.now(), elapsedMs: verdict.elapsedMs, workId: item.id, episode, sourceKey: source.sourceKey,
            reason: accepted === undefined ? verdict.reason : undefined, offsetSeconds: accepted, fromDuration, toDuration: decodedDuration ?? input.to.duration })
          if (accepted === undefined) throw new Error(verdict.reason ?? 'no-match')
          offset = accepted
          break alignment
        }
      }
      const Hls = source.format === 'hls' && !nativeHls ? (await import('hls.js')).default : undefined
      checkAbort(signal)
      if (source.selectionId !== undefined && !await window.panda.data.acceptSwitch(item.id, requested, source.selectionId, episodeKey)) throw new Error(extra.lineSwitchFailed)
      checkAbort(signal)
      if (request.retainCurrent && sourceHealthy.current && origin?.candidateId && origin.candidateId === source.candidateId) {
        handoffPending.current = false
        bridgeActive.current = false
        setReady(true)
        setWaiting(!v.paused && v.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)
        return
      }
      if (sourceHealthy.current) { captureFrame(v); keepPosition() }
      const position = retryPosition.current
      const savedKeys = chapterKeys(item.id, source)
      const savedMarks = state.chapterPresets?.[savedKeys.chapterKey] ?? state.chapterPresets?.[savedKeys.seriesKey]
      const initialSkip = savedMarks?.intro ? 0 : startPosition(source, latest.current.settings)
      const startAt = position === null ? resumePosition(initialHistory, episode, episodeKey) || initialSkip
        : Math.max(0, position + offset)
      retryPosition.current ??= startAt
      detachMedia.current?.()
      const pausedFrame = new PausedFrameLoader(v, () => latest.current.muted)
      const media = { source, offset, targetPosition: startAt, positionTries: 0, frame: pausedFrame }
      clearSuggestion()
      installed.current = media
      const finishRequest = requestMetric.current
      const finishFrame = beginPlaybackMetric('first-frame', { workId: item.id, episode, sourceKey: source.sourceKey, format: source.format })
      let finishStall: ReturnType<typeof beginPlaybackMetric> | undefined
      setCurrentMedia(source)
      setSwitchReason(undefined)
      // A new episode or source owns a different TimeRanges timeline. Clear the
      // previous segment map before metadata arrives, while retaining the aligned
      // playhead used to resume the replacement.
      setTime({ position: Math.max(0, startAt), duration: 0, buffered: [] })
      if (!source.builtIn) setSourceNotice(undefined)
      started.current = false
      sourceHealthy.current = false
      setWaiting(true); setReady(false); setPaused(!playRequested.current); setLevels([]); setActualQuality(source.quality)
      v.volume = latest.current.volume; v.muted = latest.current.muted
      v.defaultPlaybackRate = activeSpeed.current; v.playbackRate = activeSpeed.current
      let active = true, failed = false, recovered = false, positioned = false, sourceStarted = false, progressAt = performance.now()
      bufferScene.current = 'playing'
      let frameState = createFrameRateState()
      let lastPosition = v.currentTime
      let recoveryProgressFrom: number | undefined
      let lastHealthAt = progressAt
      let waitingAt: number | undefined
      let nextHealthFlush = progressAt + 5000
      let healthPlaySeconds = 0
      let healthStallSeconds = 0
      bufferSamples.current = [{ at: progressAt, ahead: 0, position: v.currentTime }]
      const alive = () => { progressAt = performance.now() }
      const listeners: Array<[string, EventListener]> = []
      const on = (name: string, listener: () => void) => { v.addEventListener(name, listener); listeners.push([name, listener]) }
      // seeked, canplay and playing can all describe the same first picture.
      // Let it reach the compositor before reading pixels for a future recovery.
      let anchorFrame = 0
      const scheduleAnchor = () => {
        if (anchorFrame) return
        anchorFrame = requestAnimationFrame(() => {
          anchorFrame = requestAnimationFrame(() => {
            anchorFrame = 0
            if (active && !failed && sourceStarted) captureFrame(v)
          })
        })
      }
      let address = source.url
      let resourceObserver: PerformanceObserver | undefined
      let reattaching = false
      const canMeasureStalls = () => sourceStarted && !failed && !reattaching && !v.paused && !v.seeking && !v.ended &&
        !latest.current.switching && !latest.current.casting && !handoffPending.current && !bridgeActive.current &&
        latest.current.dragPosition === null && !document.hidden && !session.choices.declineLowerQuality
      const restoreMediaTracks = () => {
        if (active && !failed) restoreTracks(v, hls.current, session.choices)
      }
      // HLS 会在发出轨道列表事件之后才设置默认字幕，等本次事件处理完成再恢复选择。
      function tracksChanged() {
        void Promise.resolve().then(restoreMediaTracks)
      }
      const detachTracks = watchNativeTracks(v, tracksChanged)
      let reattachWatch: StartupWatchdog | undefined
      const seekCheck = new StartupSeekCheck()
      let seekAfterDecode = false
      // Both a new AirPlay URL and a decoder reset can emit a synthetic pause
      // and reset the element clock. Keep the requested position until a frame arrives.
      const beginReattach = () => {
        seekCheck.cancel()
        pausedFrame.cancel()
        seekAfterDecode = false
        clearSuggestion()
        download.current = undefined
        reattaching = true
        positioned = false
        sourceStarted = false
        media.positionTries = 0
        setReady(false)
        setWaiting(true)
        alive()
        startup.finish()
        reattachWatch?.finish()
        reattachWatch = new StartupWatchdog(START_MS, fail)
        reattachWatch.setVisible(!document.hidden)
        reattachWatch.setEnabled(true)
      }
      const changeAddress = (mediaUrl: string, url = mediaUrl) => {
        if (!active || failed || source.url !== mediaUrl) return false
        if (address === url) return true
        if (!reattaching) {
          media.targetPosition = v.currentTime
          // Source replacement can clear the media element's paused flag while
          // an AirPlay relay is being dismissed. Preserve the playback intent
          // captured before the first relay attach.
          if (address === source.url) playRequested.current = !v.paused
        }
        beginReattach()
        address = url
        setAirPlayFailed(false)
        v.src = url
        return true
      }
      if (appleMobile && !Hls) changeAirPlayAddress.current = changeAddress
      const refresh = () => {
        // Skip hidden controls only. Playback, saving and autoplay still use the video clock.
        if (!active || reattaching || latest.current.locked) return
        const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
        if (handoffPending.current && !sourceStarted) return
        const position = v.currentTime || 0
        const buffered = bufferedRanges(v.buffered, duration)
        // Several decoder events can report the same frame and buffered ranges.
        setTime(previous => previous.position === position && previous.duration === duration &&
          previous.buffered.length === buffered.length && buffered.every((range, index) =>
            range.start === previous.buffered[index].start && range.end === previous.buffered[index].end)
          ? previous : { position, duration, buffered })
      }
      refreshClock.current = refresh
      const fail = (reason = started.current ? '播放出错' : '起播失败') => {
        if (!active || failed) return
        if (dlnaActive.current || dlnaConnecting.current) return
        if (address !== source.url) {
          changeAddress(source.url)
          setAirPlayFailed(true)
          return
        }
        failed = true
        pausedFrame.cancel()
        seekMetric.current?.('failed'); seekMetric.current = undefined
        finishRequest?.('failed', { sourceKey: source.sourceKey, format: source.format })
        finishFrame('failed')
        setSourceNotice(undefined)
        captureFrame(v)
        keepPosition()
        sourceHealthy.current = false
        v.pause()
        retry(true, reason, started.current ? 'stall' : 'probe', source)
        // After a failed decoder reset, hls.js can reattach on sourceclose.
        // Its seeks would invalidate the fallback's frame alignment on every
        // attempt. Release it once the frame and resume point have been saved.
        if (recovered && hls.current) {
          detachMedia.current?.()
          detachMedia.current = undefined
        }
      }
      const recoverHls = () => {
        if (!active || failed || dlnaActive.current || dlnaConnecting.current) return
        const instance = hls.current
        if (!instance || recovered) return fail('解码失败')
        recovered = true
        // Reattaching the decoder already retries this address. A second failure
        // before playback stabilizes should move on to the next candidate.
        if (source.candidateId) failedCandidates.current.add(source.candidateId)
        if (sourceStarted) {
          captureFrame(v)
          keepPosition()
          void save()
          media.targetPosition = v.currentTime
          sourceHealthy.current = false
        }
        beginReattach()
        try { instance.recoverMediaError() } catch { fail('解码恢复失败') }
      }
      failCurrent.current = fail
      const startup = new StartupWatchdog(START_MS, () => { if (active && !sourceStarted && playRequested.current) fail('起播超时') })
      startupWatch.current = startup
      startup.setVisible(!document.hidden)
      pausedFrame.setVisible(!document.hidden)
      const visibilityChanged = () => {
        startup.setVisible(!document.hidden)
        reattachWatch?.setVisible(!document.hidden)
        pausedFrame.setVisible(!document.hidden)
        syncMonitoring()
        if (document.hidden) {
          finishStall?.('cancelled')
          finishStall = undefined
        } else if (!latest.current.suspendTimeline) refresh()
      }
      document.addEventListener('visibilitychange', visibilityChanged)
      const advance = () => {
        if (dlnaActive.current || dlnaConnecting.current) return
        const current = latest.current
        const plan = current.sleep
        if (plan && 'episodes' in plan) {
          if (plan.episodes <= 1) {
            setSleep()
            playRequested.current = false
            v.pause()
            void save()
            notify('定时播放已结束')
            return
          }
          setSleep({ episodes: plan.episodes - 1 })
        }
        if (current.settings.loopEpisode) {
          setCancelled(false)
          seekTo(0)
          void v.play().catch(() => setPaused(true))
          return
        }
        if (current.settings.autoNext && !current.cancelled) advanceEpisode(false)
        else v.pause()
        void save()
      }
      const syncPicture = () => {
        if (!v.videoWidth || !v.videoHeight) return
        setActualQuality(resolutionQuality(v.videoWidth, v.videoHeight))
      }
      on('resize', syncPicture)
      on('loadedmetadata', () => {
        syncPicture()
        restoreMediaTracks()
        if (!Number.isFinite(v.duration) || v.duration <= 0) return fail()
        v.defaultPlaybackRate = activeSpeed.current; v.playbackRate = activeSpeed.current
        setSpeed(activeSpeed.current)
        if (!reattaching) setReady(true)
        if (!positioned) {
          positioned = true
          // hls.js has already started there; a file is moved to it here.
          const target = clamp(media.targetPosition, 0, Math.max(0, v.duration - 0.1))
          if (target > 0 && (reattaching || Math.abs(v.currentTime - target) > (v.paused ? 0.1 : 1))) {
            // A paused iPhone can leave seeking true forever if the first seek
            // runs before WebKit has decoded any data from the new source.
            seekAfterDecode = appleMobile && !Hls && !reattaching && !playRequested.current &&
              v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
            if (!seekAfterDecode) v.currentTime = target
          }
        }
        refresh()
        if (appleMobile && !Hls && !playRequested.current && !reattaching) {
          pausedFrame.schedule(() => active && !failed && !sourceStarted && !playRequested.current &&
            !dlnaActive.current && !dlnaConnecting.current, START_MS, fail)
        }
        if (playRequested.current) void v.play().catch(error => {
          if (error.name === 'NotAllowedError') {
            if (!reattaching) sourceStarted = true
            setPaused(true); setWaiting(false)
          } else if (error.name !== 'AbortError') fail()
        })
      })
      on('durationchange', refresh)
      on('progress', () => {
        // WebKit continues reporting buffered data even with the timeline off screen.
        if (!document.hidden && !latest.current.suspendTimeline) refresh()
      })
      on('play', () => {
        if (v.paused || pausedFrame.active) return
        alive()
        startup.setEnabled(playRequested.current); setPaused(false)
        if (!handoffPending.current || !request.retry || request.userRetry) wake()
      })
      const takeOver = (rechecked = false): boolean => {
        if (!active || failed || !positioned || v.seeking || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false
        pausedFrame.cancel(playRequested.current)
        const target = clamp(media.targetPosition, 0, Math.max(0, v.duration - 0.1))
        if (seekAfterDecode) {
          seekAfterDecode = false
          v.currentTime = target
          return false
        }
        const needsSeek = !sourceStarted && needsStartupSeek(v.currentTime, target, source.format,
          { initial: !origin, appleMobile, reattaching, paused: v.paused })
        // WebKit can briefly report the target at seeked and revert to zero at canplay.
        const pausedSeek = !sourceStarted && !playRequested.current && target > 0
        if (appleMobile && !rechecked && (needsSeek || pausedSeek)) {
          seekCheck.schedule(media.positionTries, () => {
            if (takeOver(true)) { finishBuffering(); refresh() }
          }, pausedSeek)
          return false
        }
        if (needsSeek) {
          if (++media.positionTries > 3) fail()
          else v.currentTime = target
          return false
        }
        seekCheck.cancel()
        if (reattaching) {
          reattachWatch?.finish()
          reattaching = false
          setReady(true)
          setPaused(v.paused)
          refresh()
        }
        finishFrame('ready')
        finishRequest?.('ready', { sourceKey: source.sourceKey, format: source.format })
        if (!started.current && !signal.aborted && request.quality) {
          episodeQuality.current = request.quality
          if (!request.suggested) sessionPreferences.quality = request.quality
        }
        if (!started.current && !signal.aborted && pendingLine && request.from === pendingLine) {
          setPendingLine(undefined)
          showOsd('check', extra.lineSwitched)
        }
        startup.finish()
        if (!started.current && source.lineKey) {
          void window.panda.data.confirmPlayback(item.id, requested, source.lineKey, episodeKey).catch(() => {})
        }
        const firstPicture = !started.current
        if (!sourceStarted) {
          alive()
          bufferScene.current = 'playing'; bufferSamples.current = []
        }
        sourceStarted = true; started.current = true; activeSource.current = source; sourceHealthy.current = true
        scheduleAnchor()
        // The old line also emits playing after a seek or a stall while its
        // replacement is probing. Only a newly installed line owns the handoff.
        if (!firstPicture) return true
        // 只有成功出画的线路才算接管。探测失败或继续沿用原线路时不改诊断。
        if (request.reason) {
          const reconnected = request.retry && origin?.candidateId && origin.candidateId === source.candidateId
          setSwitchReason(request.reason + (reconnected ? '（原线路重连）' : ''))
        }
        handoffPending.current = false
        bridgeActive.current = false
        if (handoff.current?.hasAttribute('data-visible')) {
          handoff.current?.removeAttribute('data-visible')
          clearTimeout(handoffTimer.current)
          handoffTimer.current = setTimeout(() => {
            const canvas = handoff.current
            if (canvas && !canvas.hasAttribute('data-visible')) canvas.width = canvas.height = 0
          }, 240)
        }
        return true
      }
      const finishBuffering = () => {
        finishStall?.('ready'); finishStall = undefined
        waitingAt = undefined
        setWaiting(false)
      }
      on('loadeddata', () => {
        syncPicture()
        if ((seekAfterDecode || pausedFrame.active) && takeOver()) { finishBuffering(); refresh() }
      })
      on('playing', () => {
        if (!playRequested.current && appleMobile) {
          if (takeOver()) { finishBuffering(); refresh() }
          return
        }
        const reconnected = !sourceStarted && request.retry && !request.userRetry && handoffPending.current
        if (!takeOver()) return
        finishBuffering()
        if (!failed && source.builtIn && lastNotice.current !== noticeKey) {
          lastNotice.current = noticeKey
          setSourceNotice(noticeKey)
        }
        frameState = createFrameRateState()
        monitorFrames(performance.now())
        setPaused(false); refresh()
        if (!reconnected) wake()
      })
      on('pause', () => {
        rebuffers.reset()
        if (reattaching || failed) return
        if (sourceStarted && !v.seeking) observeProgress(dlnaPosition.current ?? v.currentTime)
        recoveryProgressFrom = undefined
        startup.setEnabled(false); frameState = createFrameRateState(); setPaused(true); setWaiting(false); setIdle(false); refresh(); void save()
      })
      on('waiting', () => {
        if (canMeasureStalls() && v.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
          if (rebuffers.waiting(performance.now())) setSuggestQuality(true)
        } else rebuffers.reset()
        if (!document.hidden) finishStall ??= beginPlaybackMetric('stall', { workId: item.id, episode, sourceKey: source.sourceKey })
        recoveryProgressFrom = undefined
        frameState = createFrameRateState(); waitingAt = v.currentTime; if (!v.paused) setWaiting(true)
      })
      on('seeking', () => {
        rebuffers.reset()
        recoveryProgressFrom = undefined
        lastPosition = v.currentTime
        seekRevision.current++; frameState = createFrameRateState(); bufferSamples.current = []; alive(); setWaiting(reattaching || !v.paused); refresh()
      })
      on('seeked', () => {
        // A playing event can arrive during the initial seek; finish takeover once it settles.
        if (!sourceStarted && !takeOver() && appleMobile) return
        if (reattaching) return
        seekMetric.current?.('ready'); seekMetric.current = undefined
        frameState = createFrameRateState(); finishBuffering(); bufferScene.current = 'seek'; refresh(); void save()
      })
      on('canplay', () => {
        if (!sourceStarted && !takeOver() && appleMobile) return
        if (reattaching) return
        frameState = createFrameRateState(); setWaiting(false); refresh()
        if (!playRequested.current && !v.seeking) setPaused(true)
      })
      on('timeupdate', () => {
        if (reattaching) return
        if (canMeasureStalls() && v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) rebuffers.progress(v.currentTime)
        if (sourceStarted && !v.paused && !v.seeking) observeProgress(v.currentTime)
        // WebKit can resume after a rate change without a matching playing event.
        // Confirm forward progress on the decoded source before hiding the spinner.
        if (waitingAt !== undefined && sourceStarted && !v.paused && !v.seeking &&
          v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && v.currentTime > waitingAt + 0.05) finishBuffering()
        const current = latest.current
        const following = nextEpisode(current.item, current.episode)
        const marks = chapters(source, v.duration)
        const end = endPosition(marks, v.duration, current.settings)
        // Preloading can cover an entire short episode. Only render an idle
        // player when a visible cue changes, independently of that preload window.
        if (!document.hidden && !current.locked) {
          const previous = current.time.position
          const position = v.currentTime
          const options = { hasNext: following !== undefined, autoNext: current.settings.autoNext, cancelled: current.cancelled }
          if ((!current.suspendTimeline && Math.floor(previous) !== Math.floor(position)) ||
            (Number.isFinite(v.duration) && current.time.duration !== v.duration) ||
            showSkipIntro(previous, marks, current.settings) !== showSkipIntro(position, marks, current.settings) ||
            upNextSeconds(previous, end, options) !== upNextSeconds(position, end, options)) refresh()
        }
        // The next episode's source is chosen before this one ends, so it starts without a wait.
        if (!current.suppressNext && following !== undefined && prepared.current !== following && current.settings.autoNext && !current.cancelled &&
          sourceStarted && waitingAt === undefined && !document.hidden && networkAllowsPreload(current.settings) && canPrepareNext(v, end)) {
          prepared.current = following
          void window.panda.data.playback(item.id, following, sessionPreferences.wantedQuality(), current.item.episodeKeys?.[following - 1]).catch(() => {})
        }
        if (!v.paused && !v.seeking && current.settings.skipIntro && marks.intro && v.currentTime >= marks.intro.start && v.currentTime < marks.intro.end) {
          const previous = v.currentTime
          v.currentTime = Math.min(marks.intro.end, v.duration)
          notify('已跳过片头', { label: '撤销', onClick: () => {
            if (!active) return
            setIgnoreChapters(true)
            seekTo(previous)
          } })
        }
        if (started.current && performance.now() - savingAt.current >= HISTORY_SAVE_SECONDS * 1000) { scheduleAnchor(); void save() }
        if (!v.paused && !v.seeking && current.settings.skipIntro && !current.cancelled &&
          marks.outro !== undefined && v.currentTime >= marks.outro && v.currentTime < v.duration) {
          v.currentTime = v.duration
        }
      })
      on('ended', () => { clearSuggestion(); setSourceNotice(undefined); advance() })
      // Android WebView can dispatch an error while attaching a cached episode
      // even though the current resource has no MediaError and starts normally.
      on('error', () => {
        if (!v.error) return
        if (!hls.current) {
          if (v.error.code === v.error.MEDIA_ERR_NETWORK) fail('媒体请求失败')
          else if (v.error.code === v.error.MEDIA_ERR_DECODE) fail('解码失败')
          else fail()
        }
        // A buffered HLS stream can stop with only a native decode error and pause.
        else if (v.error.code === v.error.MEDIA_ERR_DECODE) recoverHls()
      })
      if (Hls?.isSupported()) {
        // Fill the forward buffer during playback and cap retained media behind the playhead.
        // Failed fragments retry briefly, then the player watchdog can move to another source.
        const instance = new Hls({
          enableWorker: true,
          capLevelToPlayerSize: quality !== '4K',
          startFragPrefetch: true,
          maxBufferLength: mobile ? 45 : 90,
          maxMaxBufferLength: mobile ? 90 : 180,
          maxBufferSize: (mobile ? 48 : 96) * 1000 * 1000,
          maxBufferHole: 0.2,
          backBufferLength: mobile ? 15 : 30,
          manifestLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8_000,
              maxLoadTimeMs: 15_000,
              timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
            },
          },
          playlistLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 8_000,
              maxLoadTimeMs: 15_000,
              timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
            },
          },
          fragLoadPolicy: {
            default: {
              maxTimeToFirstByteMs: 10_000,
              maxLoadTimeMs: 45_000,
              timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
              errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 8_000 },
            },
          },
          startPosition: position !== null || startAt > 0 ? startAt : -1,
        })
        hls.current = instance
        instance.on(Hls.Events.AUDIO_TRACKS_UPDATED, tracksChanged)
        instance.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, tracksChanged)
        instance.on(Hls.Events.FRAG_LOADED, function (_event, { frag, part }) {
          if (!active || failed || frag.type !== 'main' || frag.sn === 'initSegment') return
          // 低延迟 HLS 的分片统计会累计多个 part，单次耗时必须配对单次字节。
          const stats = (part ?? frag).stats
          if (!stats.aborted) download.current = measureDownload(stats.loaded, stats.loading.start, stats.loading.end)
        })
        instance.on(Hls.Events.MANIFEST_PARSED, (_event, manifest) => {
          const actual = manifest.levels.flatMap((level, index) => { const quality = resolutionQuality(level.width, level.height); return quality ? [{ quality, index, bitrate: level.bitrate }] : [] })
          setLevels(actual)
          const preferred = qualityLevelIndex(actual, request.quality ?? episodeQuality.current ?? sessionPreferences.quality ?? quality)
          if (preferred !== undefined) { instance.currentLevel = preferred; instance.autoLevelCapping = preferred }
        })
        instance.on(Hls.Events.LEVEL_SWITCHED, (_event, event) => {
          const level = instance.levels[event.level]
          if (v.videoWidth && v.videoHeight) syncPicture()
          else if (level) setActualQuality(resolutionQuality(level.width, level.height))
        })
        instance.on(Hls.Events.ERROR, (_event, error) => {
          if (!error.fatal || !active) return
          if (error.type === Hls.ErrorTypes.MEDIA_ERROR) recoverHls()
          else if (error.type === Hls.ErrorTypes.NETWORK_ERROR) fail('媒体请求失败')
          else fail()
        })
        instance.loadSource(source.url); instance.attachMedia(v)
      } else if (source.format === 'mp4' || v.canPlayType('application/vnd.apple.mpegurl')) {
        if (source.format === 'mp4') {
          resourceObserver = observeVideoDownloads(v, function (sample) {
            if (active && !failed && address === source.url) download.current = sample
          })
        }
        v.src = source.url
      } else fail()
      startup.setEnabled(playRequested.current)
      // A source can die in the middle of an episode without ever reporting an error.
      const checkProgress = () => {
        if (!active || failed || document.hidden) return
        const now = performance.now()
        monitorFrames(now)
        const elapsed = Math.min(5, Math.max(0, (now - lastHealthAt) / 1000))
        lastHealthAt = now
        const rules = playbackRules.current
        const stallMs = (rules?.buffer.stallPositionSec ?? STALL_MS / 1000) * 1000
        const watch = latest.current.error ? 'idle' : playbackWatch(v, sourceStarted, now - progressAt, stallMs)
        const previousPosition = lastPosition
        const advanced = watch === 'sample' ? playbackProgress(previousPosition, v.currentTime, v.seeking) : undefined
        if (sourceStarted && watch === 'sample') {
          if (advanced === undefined) healthStallSeconds += elapsed
          else if (advanced > previousPosition) healthPlaySeconds += elapsed
        }
        if (sourceStarted && source.sourceKey && now >= nextHealthFlush && (healthPlaySeconds || healthStallSeconds)) {
          nextHealthFlush = now + 5000
          const play = healthPlaySeconds, stall = healthStallSeconds
          healthPlaySeconds = 0; healthStallSeconds = 0
          void window.panda.sources.observe(source.sourceKey, play, stall).catch(() => {})
        }
        if (watch !== 'sample') {
          recoveryProgressFrom = undefined
          bufferSamples.current = []
          if (watch === 'idle') { lastPosition = v.currentTime; alive() }
          if (watch === 'timeout') fail('播放停滞')
          return
        }
        if (advanced !== undefined) { lastPosition = advanced; alive() }
        // A decoded frame alone does not finish recovery: the replacement must keep advancing.
        if ((recovered || failedCandidates.current.size) && sourceHealthy.current && waitingAt === undefined && lastPosition > previousPosition) {
          recoveryProgressFrom ??= lastPosition
          if (lastPosition - recoveryProgressFrom >= (rules?.buffer.playingRiseWindowSec ?? 5)) {
            recovered = false
            failedCandidates.current.clear()
          }
        } else recoveryProgressFrom = undefined
        if (rules) {
          const sample = { at: now, position: v.currentTime, ...playbackBuffer(v.buffered, v.currentTime, v.duration) }
          bufferSamples.current = [...bufferSamples.current.filter(value => now - value.at <= 30_000), sample]
          const scene = sourceStarted ? bufferScene.current : 'startup'
          bufferScene.current = 'playing'
          const verdict = shouldTakeOver(scene, bufferSamples.current, rules.buffer)
          // A short HLS buffer can keep decoding at full speed. Give a waiting
          // playhead time to refill before spending an automatic switch.
          if (verdict.reason === 'stalled') { fail('播放停滞'); return }
          const waitingForRefill = waitingAt !== undefined && latest.current.hasAlternative &&
            now - progressAt >= rules.buffer.playingRiseWindowSec * 1000
          // This is the one preventive switch that stays on a budget: the picture still
          // advances, and moving too eagerly would only make the player flap between sources.
          if (!source.drpy && address === source.url && verdict.reason === 'low-buffer' && waitingForRefill && !failedCandidates.current.size && sourceHealthy.current && v.readyState >= 2 &&
            (playbackRules.current ? evaluateSwitch(switchEvents.current, now, playbackRules.current.budget).allowed : switchEvents.current.length < 2)) {
            switchEvents.current.push({ at: now, mode: 'auto' })
            retry(true, '前向缓冲不足')
            return
          }
        }
        if (sourceStarted && now - progressAt > stallMs) { alive(); fail('播放停滞') }
      }
      // Frame adaptation only applies to accelerated playback. Share the health
      // tick and read decoder counters once per complete sampling window.
      const monitorFrames = (now: number) => {
        if (requestedSpeed.current <= 1 || typeof v.getVideoPlaybackQuality !== 'function') return
        if (document.hidden || address !== source.url || v.playbackRate !== activeSpeed.current ||
          v.paused || v.ended || v.seeking || v.readyState < 2) {
          frameState = createFrameRateState()
          return
        }
        if (frameState.baseline && now - frameState.baseline.at < FRAME_SAMPLE_MS) return
        try {
          const quality = v.getVideoPlaybackQuality()
          const result = sampleFrameRate(frameState, { at: now, totalFrames: quality.totalVideoFrames, droppedFrames: quality.droppedVideoFrames }, activeSpeed.current, requestedSpeed.current)
          frameState = result.state
          if (result.rate === activeSpeed.current) return
          const reduced = result.rate < activeSpeed.current
          activeSpeed.current = result.rate
          sessionPreferences.activeSpeed = result.rate
          v.defaultPlaybackRate = result.rate; v.playbackRate = result.rate
          setSpeed(result.rate)
          notify(fmt(reduced ? extra.speedReduced : extra.speedRestored, { speed: result.rate }))
          frameState = createFrameRateState()
        } catch { frameState = createFrameRateState() }
      }
      on('ratechange', () => {
        frameState = createFrameRateState()
        monitorFrames(performance.now())
      })
      let watchdog: ReturnType<typeof setInterval> | undefined
      const syncMonitoring = () => {
        const running = !document.hidden && !v.paused && !v.ended && !failed
        if (running === (watchdog !== undefined)) return
        // No health or recovery window should include a pause or a suspended WebView.
        lastHealthAt = progressAt = performance.now()
        lastPosition = v.currentTime
        recoveryProgressFrom = undefined
        bufferSamples.current = []
        frameState = createFrameRateState()
        clearInterval(watchdog)
        watchdog = running ? setInterval(checkProgress, 1000) : undefined
      }
      on('play', syncMonitoring)
      on('pause', syncMonitoring)
      on('ended', syncMonitoring)
      syncMonitoring()
      detachMedia.current = () => {
        seekMetric.current?.('cancelled'); seekMetric.current = undefined
        finishFrame('cancelled'); finishStall?.('cancelled')
        active = false; startup.finish(); clearInterval(watchdog)
        seekCheck.cancel()
        pausedFrame.cancel()
        resourceObserver?.disconnect()
        download.current = undefined
        cancelAnimationFrame(anchorFrame)
        reattachWatch?.finish()
        document.removeEventListener('visibilitychange', visibilityChanged)
        if (changeAirPlayAddress.current === changeAddress) changeAirPlayAddress.current = undefined
        if (failCurrent.current === fail) failCurrent.current = undefined
        if (source.sourceKey && (healthPlaySeconds > 0 || healthStallSeconds > 0)) {
          void window.panda.sources.observe(source.sourceKey, healthPlaySeconds, healthStallSeconds).catch(() => {})
        }
        if (startupWatch.current === startup) startupWatch.current = null
        void save(v)
        if (handoffPending.current && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0 && handoff.current) {
          clearTimeout(handoffTimer.current)
          try {
            // Keep the decoded pixels on screen without a synchronous JPEG round trip.
            const canvas = handoff.current
            const scale = Math.min(1, 1280 / v.videoWidth, 720 / v.videoHeight)
            canvas.width = Math.max(1, Math.floor(v.videoWidth * scale))
            canvas.height = Math.max(1, Math.floor(v.videoHeight * scale))
            const context = canvas.getContext('2d')
            if (context) {
              context.drawImage(v, 0, 0, canvas.width, canvas.height)
              canvas.setAttribute('data-visible', '')
            }
          } catch { /* Some streams forbid snapshots; a failed capture does not interrupt playback. */ }
        }
        if (refreshClock.current === refresh) refreshClock.current = undefined
        listeners.forEach(([name, listener]) => v.removeEventListener(name, listener))
        detachTracks()
        hls.current?.destroy(); hls.current = null
        v.pause(); v.removeAttribute('src'); v.load()
      }
    }
    void initialize().catch(error => {
      if (signal.aborted) return
      const reason = error instanceof Error ? error.message : ''
      requestMetric.current?.('rejected', { sourceKey: source.sourceKey, format: source.format, reason })
      if (source.sourceKey && ['frames-unavailable', 'alignment-media-unavailable', 'alignment-budget-exceeded',
        'alignment-prepare-timeout',
        'duration-suspect', 'history-inconsistent', 'no-match', 'over-budget'].includes(reason)) {
        console.info('[alignment]', source.sourceKey, reason)
      }
      handoffPending.current = false
      bridgeActive.current = false
      setWaiting(false)
      if (sourceHealthy.current) {
        setPendingLine(undefined); setReady(true)
        if (switchFailure) notify(switchFailure)
      }
      else if (request.from) {
        setPendingLine(undefined)
        setRejectedSwitch({ revision: request.revision, error: new Error(extra.manualLineFailed) })
      }
      // This line could not take over (its picture could not be verified, for one); keep
      // it out of the next automatic attempt and let the player try the remaining lines.
      else retry(true, '候选线路校验失败', undefined, source)
    })
    return () => controller.abort()
  }, [playback.data, playback.loading, playback.error])

  const lineRequestKey = JSON.stringify([item.id, requested, episodeKey ?? '', catalogueRevision,
    currentMedia?.sourceKey ?? '', currentMedia?.lineKey ?? ''])
  const lineIdentityKey = JSON.stringify([item.id, requested, episodeKey ?? '',
    currentMedia?.sourceKey ?? '', currentMedia?.lineKey ?? ''])
  const lineCache = useRef<{ key: string; value: PlaySources } | undefined>(undefined)
  const [linePickerOpen, setLinePickerOpen] = useState(false)
  const loadLines = () => {
    const previous = lineRequest.current
    if (previous?.key === lineRequestKey) return previous.promise
    if (lineCache.current?.key === lineRequestKey) return Promise.resolve(lineCache.current.value)
    const promise = window.panda.data.sources(item.id, requested, episodeKey)
    lineRequest.current = { key: lineRequestKey, promise }
    void promise.then(value => {
      lineCache.current = { key: lineRequestKey, value }
      if (mounted.current && lineRequest.current?.key === lineRequestKey) setLines(value)
    }, () => {}).finally(() => {
      if (lineRequest.current?.key === lineRequestKey) lineRequest.current = undefined
    })
    return promise
  }
  useEffect(() => {
    setLines(undefined)
    lineRequest.current = undefined
    lineCache.current = undefined
  }, [lineIdentityKey])
  useEffect(() => {
    // Older WebViews have no opening callback for the native select. Load once there
    // so the first tap still presents the real choices. A visible menu also refreshes
    // after a late catalogue revision without blanking its previous choices.
    if (!offline && (typeof PointerEvent === 'undefined' || error || linePickerOpen)) void loadLines()
  }, [lineRequestKey, error, linePickerOpen])

  useEffect(() => {
    const v = video.current
    if (v && appleMobile) v.setAttribute('webkit-playsinline', 'true')
  }, [appleMobile])

  useEffect(() => {
    setVideoZoom(MIN_VIDEO_ZOOM)
  }, [item.id, requested, episodeKey, fullscreenView])

  const changeVideoFitMode = (mode: VideoFitMode) => {
    if (!offline) sessionPreferences.videoFitMode = mode
    setVideoFitMode(mode)
    setVideoZoom(MIN_VIDEO_ZOOM)
    const label = mode === 'contain' ? extra.pictureContain : mode === 'cover' ? extra.pictureCover : extra.pictureFill
    showOsd('fullscreen', label)
  }

  const currentEffectiveZoom = () => {
    if (videoZoom > MIN_VIDEO_ZOOM) return videoZoom
    if (videoFitMode !== 'cover') return MIN_VIDEO_ZOOM
    const element = video.current
    if (!element) return MIN_VIDEO_ZOOM
    const bounds = element.getBoundingClientRect()
    const rotated = isPlayerRotated(element)
    return coverZoomFor(rotated ? bounds.height : bounds.width, rotated ? bounds.width : bounds.height, element.videoWidth, element.videoHeight)
  }

  const applyPinch = (target: PinchTarget, commit: boolean) => {
    if (target.snapped === 'contain') {
      setVideoZoom(MIN_VIDEO_ZOOM)
      setVideoFitMode('contain')
      if (commit) {
        if (!offline) sessionPreferences.videoFitMode = 'contain'
        showOsd('fullscreen-exit', extra.pictureRestored)
      }
      return
    }
    if (target.snapped === 'cover') {
      setVideoZoom(MIN_VIDEO_ZOOM)
      setVideoFitMode('cover')
      if (commit) {
        if (!offline) sessionPreferences.videoFitMode = 'cover'
        showOsd('fullscreen', extra.pictureFilled)
      }
      return
    }
    setVideoFitMode('contain')
    setVideoZoom(target.scale)
    if (commit) {
      showOsd('fullscreen', fmt(extra.pictureZoomLabel, { percent: Math.round(target.scale * 100) }))
    }
  }

  const hide = () => {
    cancelIdle()
    setIdle(true)
  }
  const gesturesEnabled = activeFullscreenGestures && ready && !casting && !danmuOpen && !panelOpen && !error
  const gestures = usePlayerGestures({
    video, idle: hideControls, enabled: gesturesEnabled && !toolsOpen, zoomEnabled: gesturesEnabled,
    holdRate: state.settings.holdSpeed ?? 2, volume: level, brightness: brightness ?? 0.7,
    onLevel: (kind, value) => {
      if (kind === 'volume' && appleMobile) return showOsd('volume', '请使用设备音量键')
      if (kind === 'volume') return setVolume(value, true)
      setBrightness(value)
      showOsd('sliders', '亮度 ' + Math.round(value * 100) + '%')
    },
    currentZoom: currentEffectiveZoom,
    onToggle: play, onPreview: setSwipePreview, onSeek: seekTo, onReveal: wake, onHide: hide,
    onPinchChange: target => applyPinch(target, false),
    onPinchEnd: target => applyPinch(target, true),
  })
  const legacyTouch = mobile && typeof window.PointerEvent === 'undefined'
  const inlineTapTime = useRef<{ time: number; x: number; y: number }>(undefined)
  const onVideoClick = (event: React.MouseEvent<HTMLVideoElement>) => {
    if (locked) return
    // Releasing a fullscreen hold after Back can still synthesize a click on
    // the same video element, now inline. Only accept a tap begun inline.
    const inlineTap = inlinePress.current || event.detail === 0
    inlinePress.current = false
    if (danmuOpen) setDanmuOpen(false)
    else if (!mobile) play()
    else if ((legacyTouch || (inlineTap && mini)) && !casting && !busy && !error) {
      const now = Date.now()
      const previous = inlineTapTime.current
      if (previous && isDoubleTap(previous, event.clientX, event.clientY, now)) {
        inlineTapTime.current = undefined
        const rect = event.currentTarget.getBoundingClientRect()
        const ratio = (event.clientX - rect.left) / rect.width
        if (ratio < 0.3) seekTo(event.currentTarget.currentTime - SEEK_STEP_SECONDS)
        else if (ratio > 0.7) seekTo(event.currentTarget.currentTime + SEEK_STEP_SECONDS)
        else play()
        return
      }
      inlineTapTime.current = { x: event.clientX, y: event.clientY, time: now }
      if (hideControls) wake()
      else hide()
    }
  }
  const position = dragPosition ?? time.position
  const progress = time.duration ? clamp(position / time.duration, 0, 1) : 0
  const prebuffered = unplayedBufferedRanges(time.buffered, time.position, time.duration)
  const bufferEnd = latestBufferedEnd(prebuffered)
  const showBufferEnd = bufferEnd !== undefined && bufferEnd > time.position + 0.05 && bufferEnd < time.duration - 0.05

  useEffect(function () {
    const element = video.current
    if (!ready || casting || !element) return
    const capture = () => previewFrames.capture(element, performance.now())
    // 与播放时钟共用低频事件，隐藏控制栏也不引入渲染或定时器。
    capture()
    element.addEventListener('loadeddata', capture)
    element.addEventListener('timeupdate', capture)
    return () => {
      element.removeEventListener('loadeddata', capture)
      element.removeEventListener('timeupdate', capture)
      previewFrames.clear()
    }
  }, [currentMedia, ready, casting, previewFrames])

  useEffect(() => {
    endTimelineDrag()
  }, [ready, currentMedia, locked, toolsOpen, casting, panelOpen, fullscreenView])

  const beginTimelineDrag = (bar: HTMLElement, id: number, x: number, y: number) => {
    endTimelineDrag()
    const point = scrubPoint(undefined, clamp(playerPointerRatio(bar, x, y)), 0, time.duration)
    seekDrag.current = { id, x, y, rotated: isPlayerRotated(bar), point }
    setSeekPreview({ ...point, dragging: true })
  }
  const timelinePoint = (bar: HTMLElement, x: number, y: number) => {
    const ratio = clamp(playerPointerRatio(bar, x, y))
    const drag = seekDrag.current
    if (!drag) return scrubPoint(undefined, ratio, 0, time.duration)
    // 顺时针旋转后的画面向上，对应屏幕坐标向右。
    const lift = drag.rotated ? x - drag.x : drag.y - y
    return scrubPoint(drag.point, ratio, lift, time.duration)
  }
  const moveTimeline = (id: number, x: number, y: number) => {
    const drag = seekDrag.current
    if (!ready || (drag && drag.id !== id) || (mobile && !drag)) return
    seekDragPending.current = { x, y }
    if (seekDragFrame.current) return
    seekDragFrame.current = requestAnimationFrame(function () {
      seekDragFrame.current = 0
      const pending = seekDragPending.current
      seekDragPending.current = null
      if (!pending || !seekBar.current) return
      const point = timelinePoint(seekBar.current, pending.x, pending.y)
      if (drag) drag.point = point
      setSeekPreview({ ...point, dragging: Boolean(drag) })
    })
  }
  const commitTimelineDrag = (bar: HTMLElement, id: number, x: number, y: number) => {
    const drag = seekDrag.current
    if (drag?.id !== id) return
    const pending = seekDragPending.current
    if (pending) drag.point = timelinePoint(bar, pending.x, pending.y)
    const target = timelinePoint(bar, x, y)
    endTimelineDrag()
    if (ready) seekTo(target.position)
  }
  const Shell = embedded ? 'div' : 'main'
  const danmuPanel = danmuOpen ? <div className="danmu-pop" role="region" aria-label={extra.danmuSettings} data-embedded={dataAttr(embedded)} data-fullscreen={dataAttr(fullscreenView)}>
    <div className="danmu-pop__head">
      <span className="danmu-pop__title">{extra.danmuSettings}</span>
      <span className="danmu-pop__status">
        {danmuLoading ? extra.danmuLoading : danmuData?.comments.length
          ? [danmuData.platformLabel, fmt(extra.danmuCount, { n: danmuData.comments.length })].filter(Boolean).join(mobile ? ' ' : ' · ')
          : extra.danmuEmpty}
      </span>
      {mobile && <button type="button" className="icon-btn danmu-pop__close" aria-label={t.action.close} onClick={() => setDanmuOpen(false)}><Icon name="close" size="sm" /></button>}
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuOpacity}</span>
      <input className="danmu-pop__range" type="range" min={20} max={100} step={5} value={Math.round(danmuOpacity * 100)} aria-label={extra.danmuOpacity} onChange={e => updateDanmuSetting({ danmuOpacity: Number(e.target.value) / 100 })} />
      <span className="danmu-pop__val">{Math.round(danmuOpacity * 100)}%</span>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuFontSize}</span>
      <div className="danmu-pop__chips">{[16, 20, 22, 26, 30].map(sz => <button key={sz} type="button" className="chip" aria-pressed={danmuFontSize === sz} onClick={() => updateDanmuSetting({ danmuFontSize: sz })}>{sz}</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuArea}</span>
      <div className="danmu-pop__chips">{DANMU_AREAS.map(area => <button key={area} type="button" className="chip" aria-pressed={danmuArea === area} onClick={() => updateDanmuSetting({ danmuArea: area })}>{area === 0.25 ? extra.danmuAreaQuarter : area === 0.5 ? extra.danmuAreaHalf : area === 0.75 ? extra.danmuAreaThreeQuarter : extra.danmuAreaFull}</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuSpeed}</span>
      <div className="danmu-pop__chips">{DANMU_SPEEDS.map(sp => <button key={sp} type="button" className="chip" aria-pressed={danmuSpeed === sp} onClick={() => updateDanmuSetting({ danmuSpeed: sp })}>{sp}×</button>)}</div>
    </div>
    <div className="danmu-pop__row">
      <span className="danmu-pop__label">{extra.danmuColor}</span>
      <div className="danmu-pop__chips">{DANMU_COLOR_MODES.map(mode => (
        <button key={mode} type="button" className="chip" aria-pressed={danmuColorMode === mode} onClick={() => updateDanmuSetting({ danmuColorMode: mode })}>
          {mode === 'colorful' && <span className="danmu-pop__swatch danmu-pop__swatch--colorful" aria-hidden="true" />}
          {mode === 'colorful' ? extra.danmuColorColorful : mode === 'original' ? extra.danmuColorOriginal : extra.danmuColorWhite}
        </button>
      ))}</div>
    </div>
    <div className="danmu-pop__row danmu-pop__row--col">
      <div className="danmu-pop__subhead">
        <span className="danmu-pop__label">{extra.danmuBlockWords}</span>
        <div className="danmu-pop__subhead-right">
          {blockedDanmuCount > 0 && <span className="danmu-pop__meta">{fmt(extra.danmuBlockedCount, { n: blockedDanmuCount })}</span>}
          {danmuBlockWords.length > 0 && <button type="button" className="danmu-pop__clear" onClick={clearDanmuBlockWords}>{extra.danmuBlockClear}</button>}
        </div>
      </div>
      <form className="danmu-pop__search" onSubmit={e => { e.preventDefault(); addDanmuBlockWords(danmuBlockInput) }}>
        <input className="danmu-pop__input" type="text" value={danmuBlockInput} maxLength={DANMU_MAX_BLOCK_WORD_LENGTH * 3} placeholder={extra.danmuBlockPlaceholder} aria-label={extra.danmuBlockWords} onChange={e => setDanmuBlockInput(e.target.value)} />
        <button type="submit" className="btn btn--sm">{extra.danmuBlockAdd}</button>
      </form>
      {danmuBlockWords.length > 0 && <div className="danmu-pop__tags">{danmuBlockWords.map(word => (
        <button key={word} type="button" className="chip danmu-pop__tag" aria-label={fmt(extra.danmuBlockRemove, { word })} onClick={() => removeDanmuBlockWord(word)}>
          <span>{word}</span>
          <span className="danmu-pop__tag-x" aria-hidden="true">×</span>
        </button>
      ))}</div>}
    </div>
    {danmuData && danmuData.candidates.length > 0 && <div className="danmu-pop__row danmu-pop__row--col">
      <span className="danmu-pop__label">{extra.danmuSource}</span>
      <div className="danmu-pop__sources">{danmuData.candidates.map(cand => (
        <button key={cand.id} type="button" className="chip" aria-pressed={danmuData.candidateId === cand.id} onClick={() => setDanmuQuery(q => ({ ...q, candidateId: cand.id, revision: q.revision + 1 }))}>
          <span title={cand.title}>{mobile
            ? [cand.platformLabel, cand.title, cand.year].filter(Boolean).join(' ')
            : `${cand.platformLabel} · ${cand.title}${cand.year ? ` (${cand.year})` : ''}`}</span>
        </button>
      ))}</div>
    </div>}
    <form className="danmu-pop__search" onSubmit={e => { e.preventDefault(); const kw = danmuKeyword.trim(); if (kw) setDanmuQuery(q => ({ keyword: kw, candidateId: undefined, revision: q.revision + 1 })) }}>
      <input className="danmu-pop__input" type="text" value={danmuKeyword} maxLength={SEARCH_QUERY_MAX} placeholder={extra.danmuSearchPlaceholder} aria-label={extra.danmuSearchPlaceholder} onChange={e => setDanmuKeyword(e.target.value)} />
      <button type="submit" className="btn btn--sm btn--primary">{extra.danmuRematch}</button>
    </form>
  </div> : null
  const appHost = embedded ? ((root.current?.closest('.mobile-watch[data-rotate-player][data-fullscreen]') as HTMLElement | null)
    ?? (root.current?.closest('.app') as HTMLElement | null) ?? document.body) : null
  const lineItems = lines?.list.map(entry => ({ value: entry.key, label: entry.name })) ?? []
  const currentLine = lines?.list.find(entry => entry.key === lines.current)
  const autoLabel = currentLine && !lines?.manual ? extra.automaticLine + ' · ' + currentLine.name : extra.automaticLine
  lineItems.unshift({ value: AUTO_LINE, label: autoLabel })
  const lineValue = lines?.manual ? lines.current ?? '' : manualLineRequested ? request.from! : AUTO_LINE
  const feedback = pendingLine ? { name: 'refresh' as const, text: extra.switchingLine } : osd
  const onPickerOpenChange = (open: boolean) => {
    if (open) setDanmuOpen(false)
    wake()
  }
  const onLinePickerOpenChange = (open: boolean) => {
    setLinePickerOpen(open)
    if (open) void loadLines()
    onPickerOpenChange(open)
  }
  const currentQuality = actualQuality ?? currentMedia?.quality
  const suggestedQuality = suggestQuality && !error && !switching && !casting && !locked && !panelOpen && !toolsOpen && !session.floating
    ? lowerQuality(currentQuality, choices) : undefined
  const qualityItems = choices.map(value => ({ value, label: value }))
  const qualityPicker = choices.length > 1 && (mobileFullscreen && !legacyTouch
    ? <MobilePlayerPicker compact label={t.player.quality} value={currentQuality ?? quality} items={qualityItems}
      onChange={changeQuality} onOpenChange={onPickerOpenChange}>{currentQuality ?? t.player.quality}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={t.player.quality} side="top" portalContainer={appHost}
      value={currentQuality ?? quality} items={qualityItems} onChange={changeQuality}>{currentQuality ?? t.player.quality}</SelectMenu>)
  const speedPicker = mobileFullscreen
    ? <MobilePlayerPicker compact label={t.player.speed} value={speed} items={SPEED_ITEMS}
      onChange={changeSpeed} onOpenChange={onPickerOpenChange}>{speedButtonLabel(speed)}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={t.player.speed} side="top" portalContainer={appHost}
      value={speed} items={SPEED_ITEMS} onChange={changeSpeed}>{speedButtonLabel(speed)}</SelectMenu>
  const linePicker = (lines || currentMedia) ? (mobile && !legacyTouch
    ? <MobilePlayerPicker label={extra.line} value={lineValue} items={lineItems}
      onChange={changeLine} onOpenChange={onLinePickerOpenChange}>{extra.line}</MobilePlayerPicker>
    : <SelectMenu className="btn btn--ghost" label={extra.line} side="top" portalContainer={appHost}
      value={lineValue} items={lineItems} onChange={changeLine} onOpenChange={onLinePickerOpenChange}>{extra.line}</SelectMenu>) : null
  const pictureButtonLabel = videoZoom > MIN_VIDEO_ZOOM
    ? `${Math.round(videoZoom * 100)}%`
    : videoFitMode === 'contain' ? extra.pictureSize : videoFitMode === 'cover' ? extra.pictureCover : extra.pictureFill
  const picturePicker = mobileFullscreen && !mini ? (legacyTouch
    ? <SelectMenu className="btn btn--ghost" label={extra.pictureSize} side="top" portalContainer={appHost}
      value={videoZoom > MIN_VIDEO_ZOOM ? 'contain' : videoFitMode} items={PICTURE_ITEMS} onChange={changeVideoFitMode}>{pictureButtonLabel}</SelectMenu>
    : <MobilePlayerPicker compact label={extra.pictureSize} value={videoZoom > MIN_VIDEO_ZOOM ? 'contain' : videoFitMode} items={PICTURE_ITEMS}
      onChange={changeVideoFitMode} onOpenChange={onPickerOpenChange}>{pictureButtonLabel}</MobilePlayerPicker>) : null
  const frameStyle = videoFrameStyle(videoFitMode, videoZoom, Boolean(mobileFullscreen && !mini))
  const videoStyle = appleMobile && brightness !== undefined ? { ...frameStyle, filter: 'brightness(' + brightness + ')' } : frameStyle
  const pinchText = gestures.zooming
    ? gestures.zooming.snapped === 'contain' ? extra.pictureRestored
      : gestures.zooming.snapped === 'cover' ? extra.pictureFilled
        : fmt(extra.pictureZoomLabel, { percent: Math.round(gestures.zooming.scale * 100) })
    : undefined
  const shade = <div className="player__shade" />
  const showingSourceNotice = sourceNotice === noticeKey && !error && !casting
  const mobileError = mobile && Boolean(error)
  const pickEpisode = (ep: number, key?: string) => {
    setPanelOpen(false)
    if (embedded && onSelectEpisode) onSelectEpisode(ep, key)
    else if (ep !== episode || key !== episodeKey) go(episodePath(item.id, ep, key), { replace: true })
  }
  return <Dialog.Root open={!inlinePicker && panelOpen} onOpenChange={inlinePicker ? undefined : setPanelOpen}><Shell className="player" ref={root} data-embedded={dataAttr(embedded)} data-mini={dataAttr(mini)} data-paused={dataAttr(paused)} data-waiting={dataAttr(busy && !error)} data-error={dataAttr(error)} data-casting={dataAttr(casting)} data-idle={dataAttr(hideControls)}
    data-status-bar={mobileFullscreen ? bar : undefined}
    data-locked={dataAttr(locked)} data-up-next={dataAttr(mini && upNext !== null && !panelOpen)}
    data-choosing-episode={dataAttr(mobile && panelOpen)} data-gesturing={dataAttr(mobile && (gestures.boosting || gestures.zooming || dragPosition !== null))}
    onPointerDown={mobile ? undefined : wake} onFocus={wake} onKeyDown={wake}>
    <video className="player__video" ref={video} style={videoStyle} playsInline preload="auto" crossOrigin="anonymous" poster={embedded ? undefined : (item.backdrop ?? undefined)}
      {...offlineEvents}
      onPointerDownCapture={() => { inlinePress.current = mini }}
      {...(activeFullscreenGestures ? gestures.handlers : {})} onContextMenu={mobile ? event => event.preventDefault() : undefined}
      onClick={onVideoClick} onDoubleClick={mobile ? undefined : toggleFullscreen} />
    <canvas className="player__handoff" ref={handoff} style={frameStyle} width={0} height={0} aria-hidden="true" />
    {mobileError && !offline && <MediaImage className="player__error-art" src={item.backdrop ?? item.poster} />}
    {mobile && shade}
    {!offline && <DanmuOverlay videoRef={video} comments={danmuData?.comments} enabled={danmuEnabled && !error && !casting} options={danmuOptions} mobile={mobile} mini={mini} avoidNotice={showingSourceNotice} />}
    {!mobile && shade}
    {suggestedQuality && <div className="player__quality-suggestion" role="group" aria-label="降低画质建议">
      <span role="status">播放频繁卡顿</span>
      <button className="btn btn--sm" onClick={() => changeQuality(suggestedQuality, true)}>切到 {suggestedQuality}</button>
      <button className="btn btn--ghost btn--sm" onClick={() => {
        session.choices.declineLowerQuality = true
        clearSuggestion()
      }}>本次不再提示</button>
    </div>}
    {showingSourceNotice && <div className="player__source-notice" role="status" key={sourceNotice}>
      <div className="player__source-notice-track" onAnimationEnd={() => setSourceNotice(undefined)}>
        <div className="player__source-notice-pill">
          <span className="player__source-notice-icon"><Icon name="alert" size="sm" /></span>
          <span>{mobile ? extra.compactSourceAdNotice : extra.sourceAdNotice}</span>
        </div>
      </div>
    </div>}
    <header className="player__top" data-clock={dataAttr(showClock)} inert={hideControls || panelOpen} onPointerDown={mobile ? wake : undefined}>
      <IconButton name="arrow-left" className="icon-btn--lg" label={fullscreen && embedded ? t.player.exitFullscreen : t.action.back} shortcut={mobileFullscreen ? undefined : 'Esc'} onClick={leave} />
      <div className="player__heading"><span className="player__title" role="heading" aria-level={1} title={item.title}>{item.title}</span>{episodeHeading(item, episode) && <span className="player__ep">{episodeHeading(item, episode)}</span>}</div>
      {mobile && canPip && <IconButton name="pip" label={t.player.pip} onClick={() => void pip()} disabled={!ready} />}
      {ready && currentMedia && !casting && <IconButton name="more" label="播放工具" onClick={() => setToolsOpen(true)} />}
      {session.compact && <IconButton name="fullscreen-exit" label="退出迷你模式" onClick={() => session.toggleCompact?.()} />}
      {mobile && !level && !casting && <IconButton name="volume-mute" label={t.player.unmute} onClick={mute} />}
      {cast?.kind === 'dlna' && currentMedia && <DlnaCasting key={`${episode}:${currentMedia.url}`} bridge={cast} media={currentMedia} video={video} player={root} enabled={ready && !error} title={[item.title, episodeHeading(item, episode)].filter(Boolean).join(' · ')} notify={notify}
        onConnecting={value => { dlnaConnecting.current = value }} onStart={startCast} onPosition={value => {
          dlnaPosition.current = value
          observeProgress(value)
          if (performance.now() - savingAt.current >= HISTORY_SAVE_SECONDS * 1000) void save()
        }} onEnd={endCast} />}
      {cast?.kind === 'airplay' && currentMedia && <AirPlayCasting key={`${episode}:${currentMedia.url}`} bridge={cast} media={currentMedia} video={video} player={root} enabled={ready && !error && Boolean(changeAirPlayAddress.current)} notify={notify}
        position={time.position} duration={time.duration} paused={paused} failed={airPlayFailed || Boolean(error)}
        onActive={setCasting} onUrl={(source, url) => changeAirPlayAddress.current?.(source, url) ?? false}
        onToggle={play} onSeek={seekTo} />}
    </header>
    {showClock && !panelOpen && (!hideControls || state.settings.fullscreenClock === 'always') && <FullscreenClock />}
    {!casting && !swipePreview && !gestures.zooming && <div className="player__center" inert={locked || panelOpen}>
      <button className="player__bigplay" aria-label={t.player.play} tabIndex={-1} onClick={play} disabled={!ready}><Icon name="play" /></button>
      {busy && !error && <span className="spinner" role="status" aria-label={extra.loading} />}
      {offlineFailed && <div className="player__error empty" role="alert"><p className="empty__text">缓存不可用，请删除后重新保存</p></div>}
      {!offline && error ? <PlaybackError error={error} retry={() => retry()} lines={lines} onChangeLine={changeLine} portalContainer={appHost} /> : null}
    </div>}
    {gestures.boosting || swipePreview || gestures.zooming ? <div className="player__gesture" data-speed={dataAttr(gestures.boosting)} role="status">
      {gestures.zooming ? <>
        <Icon name={gestures.zooming.snapped === 'contain' ? 'fullscreen-exit' : 'fullscreen'} />
        <span>{pinchText}</span>
      </> : swipePreview ? <>
        <SeekThumbnail frames={previewFrames} target={position} />
        <Icon name={swipePreview.delta < 0 ? 'rewind' : 'forward'} />
        <time>{previewTime(position)}</time>
        <span>{swipePreview.delta > 0 ? '+' : ''}{fmt(t.player.seconds, { n: swipePreview.delta })}</span>
      </> : <><Icon name="forward" /><span>{fmt(extra.holdSpeed, { speed: gestures.holdRate })}</span></>}
    </div> : <div className="osd" role="status" data-open={dataAttr(feedback)}>{feedback && <><Icon name={feedback.name} /><span>{feedback.text}</span></>}</div>}
    <button className="btn btn--glass player__skip" data-open={dataAttr(!casting && showSkipIntro(time.position, marks, state.settings) && upNext === null && !panelOpen)} onClick={() => { if (marks.intro) seekTo(marks.intro.end) }}>{t.player.skipIntro}</button>
    <div className="upnext" data-open={dataAttr(upNext !== null && !panelOpen)}><div className="upnext__label">{upNext !== null && fmt(t.player.upNext, { n: upNext })}</div><div className="upnext__title">{upcoming !== undefined && episodeHeading(item, upcoming)}</div><div className="upnext__actions"><button className="btn btn--primary btn--sm" onClick={next}>{t.player.playNow}</button><button className="btn btn--ghost btn--sm" onClick={() => setCancelled(true)}>{t.action.cancel}</button></div></div>
    <div className="player__bottom" data-has-next={dataAttr(mobileFullscreen && hasNext)} hidden={casting || mobileError} inert={casting || hideControls || mobileError || panelOpen} onPointerDown={mobile ? wake : undefined}>
      <div className="seek" ref={seekBar} role="slider" tabIndex={ready ? 0 : -1} aria-label={t.player.seek} aria-disabled={!ready} aria-valuemin={0} aria-valuemax={time.duration} aria-valuenow={Math.floor(position)} aria-valuetext={clock(position)} data-dragging={dataAttr(timelineDrag !== null)}
        style={{ '--h': (seekPreview?.ratio ?? 0) * 100 + '%' } as CSSProperties}
        onTouchStart={legacyTouch ? event => {
          if (!ready || event.touches.length !== 1) return endTimelineDrag()
          const touch = event.touches[0]
          beginTimelineDrag(event.currentTarget, touch.identifier, touch.clientX, touch.clientY)
        } : undefined}
        onTouchMove={legacyTouch ? event => {
          const touch = event.touches[0]
          if (touch) moveTimeline(touch.identifier, touch.clientX, touch.clientY)
        } : undefined}
        onTouchEnd={legacyTouch ? event => {
          const touch = event.changedTouches[0]
          if (touch) commitTimelineDrag(event.currentTarget, touch.identifier, touch.clientX, touch.clientY)
        } : undefined}
        onTouchCancel={legacyTouch ? endTimelineDrag : undefined}
        onPointerDown={event => {
          if (legacyTouch || !ready || !event.isPrimary || event.button !== 0 || seekDrag.current) return
          event.currentTarget.setPointerCapture(event.pointerId)
          beginTimelineDrag(event.currentTarget, event.pointerId, event.clientX, event.clientY)
        }}
        onPointerMove={event => {
          if (!legacyTouch && event.isPrimary) moveTimeline(event.pointerId, event.clientX, event.clientY)
        }}
        onPointerUp={event => {
          if (legacyTouch || !event.isPrimary || !event.currentTarget.hasPointerCapture(event.pointerId)) return
          commitTimelineDrag(event.currentTarget, event.pointerId, event.clientX, event.clientY)
        }}
        onPointerLeave={() => { if (!seekDrag.current) endTimelineDrag() }}
        onPointerCancel={event => { if (event.pointerId === seekDrag.current?.id) endTimelineDrag() }}
        onLostPointerCapture={event => { if (event.pointerId === seekDrag.current?.id) endTimelineDrag() }}
        onKeyDown={event => {
          if (!ready || event.ctrlKey || event.metaKey || event.altKey) return
          const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? SEEK_STEP_SECONDS
            : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -SEEK_STEP_SECONDS
              : event.key === 'PageUp' ? SEEK_STEP_SECONDS * 6 : event.key === 'PageDown' ? -SEEK_STEP_SECONDS * 6 : 0
          if (!step && event.key !== 'Home' && event.key !== 'End') return
          event.preventDefault()
          seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? time.duration : (video.current?.currentTime ?? time.position) + step)
          if (step) showOsd(step > 0 ? 'forward' : 'rewind', fmt(t.player.seconds, { n: Math.abs(step) }))
        }}>
        <div className="seek__track">
          {prebuffered.map((range, i) => <i className="seek__buffer" key={i} style={{ left: range.start / time.duration * 100 + '%', width: (range.end - range.start) / time.duration * 100 + '%' }} />)}
          <i className="seek__played" ref={seekFill} style={{ transform: `scaleX(${progress})` }} />
        </div>
        {showBufferEnd && <i className="seek__buffer-end" aria-hidden="true" style={{ left: bufferEnd / time.duration * 100 + '%' }} />}
        <span className="seek__cursor" ref={seekCursor} style={{ transform: `translateX(${progress * 100}%)` }}><i className="seek__thumb" /></span>
        {seekPreview && <span className="seek__tip" aria-hidden="true" data-fine={dataAttr(seekPreview.fine)}>
          <SeekThumbnail frames={previewFrames} target={seekPreview.position} />
          <time>{previewTime(seekPreview.position)}</time>
          {seekPreview.dragging && <small>{seekPreview.fine ? '细调中' : '上移细调'}</small>}
        </span>}
      </div>
      <div className="player__bar"><div className="player__group">
        <IconButton name={paused ? 'play' : 'pause'} className="player__play" label={paused ? t.player.play : t.player.pause} shortcut="Space" onClick={play} disabled={Boolean(error)} side="top" />
        {hasNext && !mini && <IconButton name="next" label={t.player.next} shortcut="N" onClick={next} side="top" />}
        {!mobile && <div className="player__volume"><IconButton name={volumeIcon(volume, muted)} label={level ? t.player.mute : t.player.unmute} shortcut="M" onClick={mute} side="top" />
          <Slider.Root className="slider" min={0} max={100} step={1} value={Math.round(level * 100)} onValueChange={value => setVolume(Number(value) / 100)} onValueCommitted={() => void saveVolume()}>
            <Slider.Control className="slider__control"><Slider.Track className="slider__track"><Slider.Indicator className="slider__range" /><Slider.Thumb className="slider__thumb" aria-label={t.player.volume} onKeyDown={event => {
              // Design steps: arrows move the volume by VOLUME_STEP; up/down also show the level.
              const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
              if (!direction || event.ctrlKey || event.metaKey || event.altKey) return
              event.preventDefault() // Base UI skips its own 1% step for prevented events
              setVolume(level + direction * VOLUME_STEP, event.key === 'ArrowUp' || event.key === 'ArrowDown')
            }} /></Slider.Track></Slider.Control>
          </Slider.Root>
        </div>}
        <div className="player__time"><time ref={currentTimeLabel}>{clock(position)}</time>{time.duration > 0 && <span><span className="player__time-divider"> / </span><time>{clock(time.duration)}</time></span>}</div>
      </div><div className="player__group">
        {mini && <div className="player__mini-actions">
          {speedPicker}
          {qualityPicker}
          {linePicker}
        </div>}
        {!offline && <div className="player__danmu-wrap">
          <IconButton name="subtitles" className={`player__danmu-btn${danmuEnabled ? ' player__danmu-btn--on' : ''}`} label={danmuEnabled ? extra.danmuDisable : extra.danmuEnable} shortcut="D" onClick={toggleDanmu} side="top" />
          <button type="button" className="btn btn--ghost player__danmu-cfg" aria-label={extra.danmuSettings} aria-expanded={danmuOpen} onClick={() => setDanmuOpen(v => !v)}>{extra.danmu}</button>
          {!embedded && danmuPanel}
        </div>}
        {!mini && item.episodes && (inlinePicker
          ? <button ref={pickerButton} className="btn btn--ghost player__episodes" aria-expanded={panelOpen} onClick={() => setPanelOpen(true)}>{t.player.episodes}</button>
          : <Dialog.Trigger className="btn btn--ghost player__episodes">{t.player.episodes}</Dialog.Trigger>)}
        {!mini && speedPicker}
        {!mini && qualityPicker}
        {!mini && picturePicker}
        {!mini && linePicker}
        {!embedded && canPip && <IconButton name="pip" label={t.player.pip} onClick={() => void pip()} disabled={!ready} side="top" />}
        <IconButton className="player__fullscreen" name={showExitFullscreen ? 'fullscreen-exit' : 'fullscreen'}
          label={showExitFullscreen ? t.player.exitFullscreen : t.player.fullscreen} shortcut="F" onClick={toggleFullscreen} side="top" />
      </div></div>
    </div>
    {gesturesEnabled && !hideControls && dragPosition === null &&
      <button type="button" className="player__lock" aria-label={extra.lockScreen} onPointerDown={wake} onClick={() => setLocked(true)}>
        <Icon name="unlock" size="lg" />
      </button>}
    {toolsOpen && ready && currentMedia && video.current && <PlayerTools video={video.current} hls={hls.current} media={currentMedia}
      cacheContext={offline ? undefined : { item, episode, episodeKey, quality }}
      download={download} switchReason={switchReason}
      title={[item.title, episodeHeading(item, episode)].filter(Boolean).join(' · ')}
      {...keys} line={currentLine?.name} close={() => { setToolsOpen(false); wake() }}
      replay={() => {
        setToolsOpen(false)
        setCancelled(false)
        setIgnoreChapters(true)
        seekTo(0)
        if (video.current?.paused) play()
      }}>
      {window.panda.syncHistory && state.settings.lanHistory && state.settings.pairedOnly && !state.settings.privateMode &&
        <button onClick={() => void handoffPlayback()}>接力到配对设备</button>}
      {session.floatVideo && <button onClick={() => {
        setToolsOpen(false)
        void session.floatVideo?.().catch(error => notify(errorText(error)))
      }}>应用内悬浮</button>}
      {session.toggleCompact && !fullscreen && <button onClick={() => {
        setToolsOpen(false)
        session.toggleCompact?.()
      }}>{session.compact ? '还原窗口' : '迷你播放器'}</button>}
      {state.settings.skipIntro && <button aria-pressed={ignoreChapters} onClick={() => setIgnoreChapters(!ignoreChapters)}>本集不跳过</button>}
    </PlayerTools>}
    {session.floating && <button className="float-toggle" aria-label={paused ? '小窗播放' : '小窗暂停'} onClick={play}><Icon name={paused ? 'play' : 'pause'} /></button>}
    {locked && <LockedScreen onUnlock={() => setLocked(false)} />}
    {embedded && danmuPanel && appHost && createPortal(<>
      {fullscreenView && <div className="danmu-sheet__scrim" onClick={() => setDanmuOpen(false)} />}
      {danmuPanel}
    </>, appHost)}
    {item.episodes && inlinePicker && panelOpen && <>
      <div className="player__panel-scrim" onClick={() => setPanelOpen(false)} />
      <div className="player__panel player__panel--dialog" data-open="" ref={panel} role="dialog" aria-modal="true" aria-label={t.player.episodes}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); setPanelOpen(false) }
          else wrapDialogTab(event)
        }}>
        <EpisodePicker item={item} current={episode} onSelect={pickEpisode}
          title={<h2 className="player__panel-title">{t.player.episodes}</h2>}
          close={<button ref={panelClose} className="icon-btn" aria-label={t.action.close} onClick={() => setPanelOpen(false)}><Icon name="close" /></button>} />
      </div>
    </>}
    {item.episodes && !inlinePicker && <Dialog.Portal container={root}>
      <Dialog.Backdrop className="player__panel-scrim" />
      <Dialog.Popup className="player__panel player__panel--dialog" ref={panel} initialFocus={() => {
        const current = panel.current?.querySelector<HTMLElement>('[data-current]')
        if (!embedded) current?.scrollIntoView({ block: 'center' })
        return current ?? panelClose.current ?? true
      }}>
        <EpisodePicker item={item} current={episode}
          title={<Dialog.Title className="player__panel-title">{t.player.episodes}</Dialog.Title>}
          close={<Dialog.Close ref={panelClose} className="icon-btn" aria-label={t.action.close}><Icon name="close" /></Dialog.Close>}
          onSelect={pickEpisode} />
      </Dialog.Popup>
    </Dialog.Portal>}
  </Shell></Dialog.Root>
}
