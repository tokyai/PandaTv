import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { IconButton } from './components'
import { errorText, useNotify } from './state'
import type { ViewingChoices } from './playback-preferences'

type Sleep = { until: number } | { episodes: number }
type Session = {
  choices: ViewingChoices
  sleep?: Sleep
  setSleep: (value?: Sleep) => void
  floating: boolean
  floatVideo?: () => Promise<void>
  compact: boolean
  toggleCompact?: () => void
}
const Context = createContext<Session>({ choices: {}, floating: false, compact: false, setSleep: () => {} })

/** 定时计划跟随当前影片，切集保留，关闭播放页后自动释放。 */
export function usePlaybackSession() { return useContext(Context) }

/** 保持子树位置和影片标识不变，使小窗与详情页共用同一媒体元素。 */
export function PlaybackSession({ children, floating, floatVideo, restore, close }: {
  children: ReactNode; floating: boolean; floatVideo?: () => Promise<void>; restore(): void; close(): void
}) {
  const [sleep, setSleep] = useState<Sleep>()
  // App 按作品挂载会话，切集重建视频节点时保留选择，离开作品即释放。
  const choices = useRef<ViewingChoices>({})
  const [compact, setCompact] = useState(false)
  const notify = useNotify()
  const shell = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number }>(undefined)
  const resize = window.panda.window.setMini
  const miniRequested = useRef(false)
  const toggleCompact = resize && (() => {
    if (miniRequested.current !== compact) return
    miniRequested.current = !compact
    void resize(!compact).then(() => setCompact(!compact)).catch(error => {
      miniRequested.current = compact
      notify(errorText(error))
    })
  })
  useEffect(() => () => {
    // 离开播放页时还原尚未退出的小窗，包含正在等待主进程响应的进入请求。
    if (miniRequested.current) void resize?.(false).catch(error => notify(errorText(error)))
  }, [resize, notify])
  const move = (x: number, y: number, snap: boolean) => {
    const box = shell.current
    if (!box) return
    const maxX = innerWidth - box.offsetWidth - 12
    const maxY = innerHeight - box.offsetHeight - 78
    let left = Math.min(x, maxX)
    if (snap) left = x < maxX / 2 ? 12 : maxX
    box.style.left = Math.max(12, left) + 'px'
    box.style.top = Math.max(12, Math.min(y, maxY)) + 'px'
  }
  useEffect(() => {
    if (!floating) return
    const adjust = () => {
      const rect = shell.current?.getBoundingClientRect()
      if (rect) move(rect.left, rect.top, true)
    }
    adjust()
    window.addEventListener('resize', adjust)
    return () => window.removeEventListener('resize', adjust)
  }, [floating])
  return <Context.Provider value={{ choices: choices.current, sleep, setSleep, floating, floatVideo, compact, toggleCompact }}>
    <div ref={shell} className={floating ? 'watch-float' : 'watch-session'} data-compact={compact || undefined}>
      {children}
      {floating && <div className="watch-float__controls" onPointerDown={event => {
        if ((event.target as Element).closest('button')) return
        const rect = event.currentTarget.getBoundingClientRect()
        drag.current = { x: event.clientX - rect.left, y: event.clientY - rect.top }
        event.currentTarget.setPointerCapture(event.pointerId)
      }} onPointerMove={event => {
        if (drag.current) move(event.clientX - drag.current.x, event.clientY - drag.current.y, false)
      }} onLostPointerCapture={() => {
        drag.current = undefined
        const rect = shell.current?.getBoundingClientRect()
        if (rect) move(rect.left, rect.top, true)
      }}>
        <IconButton name="fullscreen" label="恢复播放页" onClick={restore} />
        <IconButton name="close" label="关闭悬浮窗" onClick={close} />
      </div>}
    </div>
  </Context.Provider>
}
