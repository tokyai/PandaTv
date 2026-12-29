import { useEffect, useState } from 'react'
import type { OfflineItem } from '../shared/api'
import type { CollectionInfo, MediaItem } from '../contract/types'
import { errorText, useConfirm, useNotify, useRemote, useUser } from './state'

/** 仅从本机索引打开缓存，断网时无需加载影片详情或重新选源。 */
export function OfflineLibrary() {
  const api = window.panda.offline!
  const confirm = useConfirm()
  const notify = useNotify()
  const [rows, setRows] = useState<OfflineItem[]>([])
  const [revision, setRevision] = useState(0)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState('')
  const playing = rows.find(row => row.key === selected)
  const active = rows.some(row => row.active)
  const refresh = () => setRevision(value => value + 1)
  useEffect(() => {
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const entries = await api.list()
        if (closed) return
        setRows(entries)
        setFailed(false)
        if (entries.some(entry => entry.active)) timer = setTimeout(load, 700)
      } catch { if (!closed) setFailed(true) }
    }
    void load()
    return () => { closed = true; clearTimeout(timer) }
  }, [api, revision])
  const remove = async (row: OfflineItem) => {
    try {
      if (row.active) await api.cancel()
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
  return <section className="setgroup offline-library">
    <h2 className="setgroup__label">离线缓存</h2>
    <p>在播放工具中确认授权后保存 MP4。单个文件最多 2 GiB，共 8 GiB，最多 100 条，每次保存一个视频。</p>
    {failed && <button className="btn btn--sm" onClick={refresh}>读取失败，重新加载</button>}
    {playing?.url && <div>
      <video key={playing.key} src={playing.url} aria-label={playing.title} controls playsInline autoPlay
        onPlay={pauseOtherVideo} onError={() => notify('缓存不可用，请删除后重新保存')} />
      <button className="btn btn--sm" onClick={() => setSelected('')}>关闭离线播放</button>
    </div>}
    {rows.map(row => <div className="setrow" key={row.key}>
      <div className="setrow__info"><span className="setrow__label">{row.title}</span>
        <p>{row.active && '正在缓存 · '}{!row.complete && !row.active && '已中断，请删除后重试 · '}{(row.bytes / 1048576).toFixed(1)} MiB</p>
      </div>
      <div className="setrow__side">
        {row.complete && <button className="btn btn--sm" onClick={() => setSelected(row.key)}>离线播放</button>}
        <button className="btn btn--sm" disabled={(active && !row.active) || selected === row.key}
          onClick={() => void remove(row)}>{row.active ? '取消缓存' : '删除'}</button>
      </div>
    </div>)}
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

/** 只比较收藏页已加载的集数，不在列表逐部发起片源请求。 */
export function CollectionEditor({ item }: { item: MediaItem }) {
  const { state, dispatch } = useUser()
  const notify = useNotify()
  const saved = state.collections?.[item.id]
  const [name, setName] = useState('')
  const count = item.episodes ?? 0
  const added = count - (saved?.count ?? count)
  const update = (value: CollectionInfo) => {
    void dispatch({ type: 'collection', id: item.id, value }).catch(error => notify(errorText(error)))
  }
  return <details className="collection-edit">
    <summary>{saved?.folder || '添加分类'}{added > 0 && ' · 新增 ' + added + ' 集'}</summary>
    <div className="play-options">
      {['想看', '在看', '已看完'].map(folder => <button key={folder} onClick={() => update({ folder })}>{folder}</button>)}
      <input placeholder="自定义片单" aria-label="自定义片单" maxLength={32} value={name} onChange={e => setName(e.target.value)} />
      <button disabled={!name.trim()} onClick={() => update({ folder: name.trim() })}>保存分类</button>
      {count > 0 && <button onClick={() => update({ count })}>{'标记已更新至 ' + count + ' 集'}</button>}
    </div>
  </details>
}
