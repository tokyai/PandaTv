import { useEffect, useState, type MouseEvent } from 'react'
import type { OfflineItem, OfflineSettings } from '../shared/api'
import type { CollectionInfo, HistoryEntry, MediaItem } from '../contract/types'
import { episodeLabel } from '../contract/rules'
import { EmptyState, Icon, Spinner } from './components'
import { collectionCatalogue, collectionStatus, confirmCollection, observeCollection, type CollectionStatus } from './library'
import { OfflinePlayer } from './OfflinePlayer'
import { episodePath, go, onRouteLeave, useBackHandler } from './router'
import { errorText, useConfirm, useNotify, useRemote, useUser } from './state'

function cacheSize(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GiB'
  if (bytes > 0 && bytes < 1024 ** 2) return Math.ceil(bytes / 1024) + ' KiB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB'
}

function cacheStatus(row: OfflineItem) {
  if (row.active) return '正在缓存'
  if (row.queued) return '等待缓存'
  if (row.complete && row.url) return '已完成'
  switch (row.failure) {
    case 'wifi': return '无法确认 Wi-Fi 连接，连接后请重试'
    case 'space': return '空间不足，请提高缓存上限或手动释放空间'
    case 'size': return '文件超过 2 GiB，无法缓存'
    case 'format': return '当前片源不是可缓存的 MP4'
    case 'source': return '缓存失败，请检查网络和片源'
    case 'storage': return '写入失败，请检查本机存储空间'
  }
  if (row.workId) return '已中断，可重试'
  return '已中断，请删除后重新缓存'
}

/** 仅从本机索引打开缓存，断网时无需加载影片详情或重新选源。 */
export function OfflineLibrary() {
  const api = window.panda.offline!
  const confirm = useConfirm()
  const notify = useNotify()
  const [rows, setRows] = useState<OfflineItem[]>()
  const [settings, setSettings] = useState<OfflineSettings>()
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState('')
  const playing = rows?.find(row => row.key === selected)
  useBackHandler(Boolean(playing), () => setSelected(''))
  const refresh = () => setRevision(value => value + 1)
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const [entries, config] = await Promise.all([api.list(), api.settings()])
        if (closed) return
        setRows(entries)
        setSettings(config)
        setFailed(false)
        if (entries.some(entry => entry.active || entry.queued)) timer = setTimeout(load, 700)
      } catch { if (!closed) setFailed(true) }
    }
    void load()
    return () => { closed = true; clearTimeout(timer) }
  }, [api, revision])
  const configure = async (config: OfflineSettings) => {
    setSaving(true)
    try {
      await api.configure(config)
      setSettings(config)
    } catch { notify('缓存设置保存失败，请重试') }
    finally { setSaving(false); refresh() }
  }
  const retry = async (row: OfflineItem) => {
    try { await api.retry(row.key) }
    catch { notify('无法重试，请检查任务状态') }
    refresh()
  }
  const remove = async (row: OfflineItem) => {
    try {
      if (row.active || row.queued) await api.cancel(row.key)
      else {
        if (!await confirm({ title: '删除本机缓存？', description: row.title, confirm: '删除', danger: true })) return
        await api.remove(row.key)
      }
    } catch { notify('无法操作缓存，请重试') }
    refresh()
  }
  const pauseOtherVideo = () => {
    document.querySelector<HTMLVideoElement>('.watch-float video')?.pause()
  }
  function renderRow(row: OfflineItem) {
    const selectedRow = row.key === selected
    const pending = row.active || row.queued
    return <div className="setrow" key={row.key} role="group" aria-label={row.title}>
      <div className="setrow__info"><span className="setrow__label">{row.title}</span>
        <p>{cacheStatus(row)}　{cacheSize(row.bytes)}</p>
      </div>
      <div className="setrow__side">
        {row.complete && row.url && <button className="btn btn--sm" onClick={() => setSelected(selectedRow ? '' : row.key)}>
          {selectedRow ? '关闭离线播放' : '离线播放'}
        </button>}
        {!pending && !row.complete && row.workId &&
          <button className="btn btn--sm" onClick={() => void retry(row)}>重试</button>}
        <button className="btn btn--sm" disabled={selectedRow}
          onClick={() => void remove(row)}>{pending ? '取消缓存' : '删除'}</button>
      </div>
      {selectedRow && row.url && <OfflinePlayer row={row} onPlay={pauseOtherVideo} close={() => setSelected('')} />}
    </div>
  }
  if (!rows && !failed) return <Spinner />
  const used = rows?.reduce((sum, row) => sum + row.bytes, 0) ?? 0
  return <section className="offline-library" aria-label="本机缓存">
    {failed && <button className="btn btn--sm" onClick={refresh}>读取失败，重新加载</button>}
    {rows && settings && <div className="offline-library__usage">
      <span>本机缓存 {rows.length} / 100</span>
      <span>已用 {cacheSize(used)} / {settings.limitGiB} GiB</span>
    </div>}
    {settings && <div className="offline-library__settings">
      <label>空间上限
        <select disabled={saving} value={settings.limitGiB} onChange={e => void configure({ ...settings, limitGiB: Number(e.target.value) })}>
          {[1, 2, 4, 8, 16, 32, 64, 128, 200].map(n => <option key={n} value={n}>{n} GiB</option>)}
        </select>
      </label>
      {settings.wifiSupported !== false && <label><input type="checkbox" disabled={saving} checked={settings.wifiOnly}
        onChange={e => void configure({ ...settings, wifiOnly: e.target.checked })} />仅 Wi-Fi 缓存</label>}
      {settings.wifiSupported === false && settings.wifiOnly &&
        <button className="btn btn--sm" disabled={saving} onClick={() => void configure({ ...settings, wifiOnly: false })}>
          关闭仅 Wi-Fi 限制
        </button>}
    </div>}
    {settings && used >= settings.limitGiB * 1024 ** 3 &&
      <p role="alert">已达到空间上限，请提高上限或手动删除缓存。</p>}
    {settings?.wifiSupported === false && <p>当前系统无法检测 Wi-Fi。
      {settings.wifiOnly ? '已保留原有限制，缓存已阻止。关闭限制后可使用任意网络重试。' : '仅 Wi-Fi 缓存不可用，下载可能使用移动数据。'}
    </p>}
    {settings?.wifiSupported !== false && settings?.wifiOnly &&
      <p>无法确认 Wi-Fi 或下载中途切换到其他网络时会停止缓存，恢复后可手动重试。</p>}
    {rows?.length === 0 && <EmptyState icon="download" text="还没有离线缓存">
      <p>播放 MP4 时，在「播放工具」中选择「缓存 MP4」，确认有权保存后即可缓存。</p>
    </EmptyState>}
    {rows?.map(renderRow)}
    {rows && <p className="offline-library__limit">按加入顺序逐集缓存，单个 MP4 最多 2 GiB。空间不足时不会自动删除已有缓存。</p>}
  </section>
}

/** 只有在两端都关闭同步时才更换本机配对码，避免把配对过程暴露给局域网。 */
export function PairingSettings() {
  const { state, dispatch } = useUser()
  const api = window.panda.pairing!
  const notify = useNotify()
  const confirm = useConfirm()
  const status = useRemote(api.fingerprint, [])
  const [code, setCode] = useState('')
  const [generated, setGenerated] = useState('')
  const [busy, setBusy] = useState(false)
  const paired = Boolean(state.settings.pairedOnly)
  const locked = busy || Boolean(state.settings.lanHistory)
  const mode = async () => {
    if (paired && !await confirm({ title: '恢复局域网开放模式？', description: '启用同步后，局域网内开启同步的旧版客户端也可交换记录。', confirm: '恢复开放' })) return
    try { await dispatch({ type: 'settings', patch: { pairedOnly: !paired } }) }
    catch (error) { notify(errorText(error)) }
  }
  const update = async (value: string | null) => {
    if (locked) return
    if (value && !/^[0-9a-f]{32}$/.test(value)) return notify('请输入另一端生成的 32 位配对码')
    setBusy(true)
    try {
      await api.replace(value)
      setCode('')
      setGenerated('')
      status.reload()
      notify(value ? '配对已保存，请核对两端编号后开启同步' : '已撤销配对，同步保持关闭')
    } catch { notify('无法保存配对，请重试') }
    finally { setBusy(false) }
  }
  const generate = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const next = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
    setGenerated(next)
    setCode(next)
  }
  return <>
    <div className="setrow"><span className="setrow__label">仅限配对设备</span>
      <button role="switch" aria-label="仅限配对设备" className="switch" aria-checked={paired} data-checked={paired || undefined}
        disabled={locked} onClick={() => void mode()}><span className="switch__thumb" /></button>
    </div>
    {locked && <p className="pairing">关闭局域网同步后可更改配对设置</p>}
    {paired && <div className="pairing">
      <p>{status.data ? '已配对 · 编号 ' + status.data : '尚未配对，无法同步'}</p>
      {!locked && <>{status.data ? <button className="btn btn--sm" onClick={() => void update(null)}>撤销配对</button> : <>
        <p>在一台设备生成配对码，另一台输入相同的码，两端分别保存。仅与受信任的设备分享，重新配对请先撤销。</p>
        {generated && <p><code>{generated}</code></p>}
        <div className="play-options">
          <button onClick={generate}>生成配对码</button>
          <input aria-label="配对码" type="password" autoComplete="off" maxLength={32} value={code} placeholder="输入另一端配对码"
            onChange={e => { setGenerated(''); setCode(e.target.value.trim().toLowerCase()) }} />
          <button disabled={code.length !== 32} onClick={() => void update(code)}>确认配对</button>
        </div>
      </>}</>}
    </div>}
  </>
}

/** 只在用户主动检查或播放一部作品时查询片源，确认更新不改变观看进度。 */
export function CollectionEditor({ item, status, progress }: {
  item: MediaItem; status?: CollectionStatus; progress?: Map<number | string, HistoryEntry>
}) {
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const saved = state.collections?.[item.id]
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const unit = item.unit ?? (item.type === 'variety' ? '期' : '集')
  const first = status?.first
  async function update(value: CollectionInfo) {
    try { await dispatch({ type: 'collection', id: item.id, value }) }
    catch (error) { notify(errorText(error)) }
  }
  function selectFolder(event: MouseEvent<HTMLButtonElement>) {
    void update({ folder: event.currentTarget.value })
  }
  async function check(play: boolean) {
    if (busy) return
    setBusy(true)
    let left = false
    const unsubscribe = onRouteLeave(() => { left = true })
    try {
      // 保存的集号可能已下架或重排，直达前再用这部作品的实际目录定位。
      const available = await window.panda.data.availability(item.id, undefined, undefined, !play, 'collection')
      if (left) return
      const current = collectionCatalogue(available)
      if (!current) return notify('暂未找到可播选集，请稍后重试')
      const value = observeCollection(saved, current)
      if (value) await dispatch({ type: 'collection', id: item.id, value })
      if (left) return
      const next = collectionStatus(current, saved, progress)
      if (!play) return notify(next.added ? `新增 ${next.added} ${unit}` : '暂未发现更新')
      if (!next.first) return notify('可播选集已全部看完')
      go(episodePath(item.id, next.first.number, next.first.key))
    } catch (error) {
      if (!left) notify(errorText(error))
    } finally {
      unsubscribe()
      setBusy(false)
    }
  }
  return <div className="collection-edit">
    {status && <div className="collection-counts">
      {status.added > 0 && <strong>新增 {status.added} {unit}</strong>}
      <span>{status.unwatched ? `未看 ${status.unwatched} ${unit}` : '已全部看完'}</span>
    </div>}
    {first && <button className="collection-play" disabled={busy} onClick={() => void check(true)}>
      <Icon name="play" size="sm" />{first.resume ? '续播' : '播放'}{episodeLabel(item, first.number)}
    </button>}
    {!first && item.type !== 'movie' && <button className="collection-play" disabled={busy} onClick={() => void check(false)}>
      {busy ? '正在检查' : '检查更新'}
    </button>}
    <div className="collection-actions">
      {status && status.added > 0 && <button className="collection-ack" disabled={busy}
        onClick={() => void update(confirmCollection(status.current))}>确认更新</button>}
      <details>
        <summary>{saved?.folder || '分类'}</summary>
        <div className="play-options">
          {first && <button disabled={busy} onClick={() => void check(false)}>{busy ? '正在检查' : '检查更新'}</button>}
          {['想看', '在看', '已看完'].map(folder => <button key={folder} value={folder}
            aria-pressed={saved?.folder === folder} onClick={selectFolder}>{folder}</button>)}
          <input placeholder="自定义片单" aria-label="自定义片单" maxLength={32} value={name} onChange={e => setName(e.target.value)} />
          <button disabled={!name.trim()} onClick={() => void update({ folder: name.trim() })}>保存分类</button>
        </div>
      </details>
    </div>
  </div>
}
