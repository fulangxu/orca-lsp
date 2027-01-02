import type { OrcaWorkerApi } from 'orca/worker'
import { setTimeout as delay } from 'node:timers/promises'
import { indexHeaders, matchHeaders, type HeaderIndex } from './file-search'
import { checkClangd, createSessions } from './clangd'
import { checkedFile, currentWorkspace, resolveWorkspace } from './workspace'

// 同时只允许一次诊断，停用时也要阻止正在等待工作区列表的请求启动进程。
let stopping = new AbortController()
let active: ReturnType<typeof checkClangd> | undefined
const searches = new Map<string, AbortController>()
const sessions = createSessions()
let semantic: AbortController | undefined
// 仅保留最近工作区的完整快照，取消、错误或旧请求不能写回。
let cache: { owner: string; key: string; index: HeaderIndex } | undefined

/** 取消本次诊断并等待管道关闭。请求本身负责向面板报告失败。 */
export async function deactivate(): Promise<void> {
  stopping.abort()
  searches.clear()
  cache = undefined
  await sessions.stop(true)
  if (active) await Promise.allSettled([active])
}

/** 仅在面板请求时访问宿主。保留宿主的权限拒绝和文件打开错误。 */
export default function activate(orca: OrcaWorkerApi): void {
  // 同一模块可在停用后被宿主重新激活，不能沿用上次已取消的信号。
  if (stopping.signal.aborted) stopping = new AbortController()
  orca.panels.handle('worker.ping', async () => ({ reply: 'pong' as const }))

  orca.panels.handle('semantic.stop', async () => {
    semantic?.abort()
    await sessions.stop()
    return { stopped: true as const }
  })

  orca.panels.handle('semantic.query', async (input, { signal }) => {
    if (typeof input?.directory !== 'string' || input.directory.length > 1024 ||
        (input.kind === 'symbols' ? typeof input.name !== 'string' || !input.name.trim() || input.name.length > 256
          : input.kind !== 'definition' || typeof input.path !== 'string' ||
            !Number.isInteger(input.line) || !Number.isInteger(input.column))) {
      throw new Error('无效的语义查询参数')
    }
    if (active) throw new Error('请等待 clangd 检查结束')
    semantic?.abort()
    const controller = new AbortController()
    semantic = controller
    const cancel = AbortSignal.any([signal, stopping.signal, controller.signal])
    try {
      const row = await currentWorkspace(orca, input.workspaceId)
      const target = await resolveWorkspace(row, cancel)
      return await sessions.run(target, input, cancel)
    } finally {
      if (semantic === controller) semantic = undefined
    }
  })

  orca.panels.handle('headers.cancel', (_input, { panel }) => {
    const pending = searches.get(panel.id)
    pending?.abort()
    if (cache?.owner === panel.id) cache = undefined
    return { cancelled: !!pending }
  })

  orca.panels.handle('headers.search', async (input, { panel, signal }) => {
    if (typeof input?.query !== 'string' || !input.query.trim() || input.query.length > 256 ||
        typeof input.refresh !== 'boolean') throw new Error('请输入 1 至 256 个字符')
    searches.get(panel.id)?.abort()
    const request = new AbortController()
    searches.set(panel.id, request)
    const cancel = AbortSignal.any([signal, stopping.signal, request.signal])
    try {
      // 在访问工作区前合并连续输入，减少 WSL 主机查询。
      if (!input.refresh) await delay(150, undefined, { signal: cancel })
      const row = await currentWorkspace(orca, input.workspaceId)
      cancel.throwIfAborted()
      const key = JSON.stringify([panel.id, row.id, row.hostId, row.path])
      if (input.refresh || cache?.key !== key) {
        cache = undefined
        const target = await resolveWorkspace(row, cancel)
        const index = await indexHeaders(target, cancel)
        cancel.throwIfAborted()
        cache = { owner: panel.id, key, index }
      }
      return matchHeaders(cache.index, input.query)
    } finally {
      if (searches.get(panel.id) === request) searches.delete(panel.id)
    }
  })

  orca.panels.handle('clangd.check', async (input, { signal }) => {
    const target = await currentWorkspace(orca, input?.workspaceId)
    if (active || semantic) throw new Error('已有 clangd 请求正在进行')
    await sessions.stop()
    if (active || semantic) throw new Error('已有 clangd 请求正在进行')
    const cancel = AbortSignal.any([signal, stopping.signal])
    active = checkClangd(target, cancel, input.executable)
    try {
      return await active
    } finally {
      active = undefined
    }
  })

  orca.panels.handle('workspaces.list', async () => {
    const result = await orca.host.call('workspace.list')
    return {
      workspaces: result.workspaces
        .filter(({ hostId }) => !hostId?.startsWith('ssh:'))
        .map(({ id, name, hostId, path }) => ({ id, name, hostId, path })),
      truncated: result.truncated,
      skipped: result.skippedHosts?.length ?? 0
    }
  })

  orca.panels.handle('file.open', async (input, { signal }) => {
    const cancel = AbortSignal.any([signal, stopping.signal])
    const row = await currentWorkspace(orca, input?.workspaceId)
    const target = await resolveWorkspace(row, cancel)
    const path = await checkedFile(target, input.path, cancel)
    // 文件系统检查期间可能发生工作区切换或主机下线。
    const latest = await currentWorkspace(orca, target.id)
    if (latest.hostId !== row.hostId || latest.path !== row.path) {
      throw new Error('工作区位置已变化，请刷新列表')
    }
    cancel.throwIfAborted()
    return orca.host.call('editor.open', { workspaceId: target.id, path })
  })
}
