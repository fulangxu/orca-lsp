import { spawn } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { CancellationStrategy, CancellationTokenSource, createMessageConnection } from 'vscode-jsonrpc/node'
import type { Workspace } from './protocol'
import { fileUri, resolveWorkspace, type WorkspaceTarget } from './workspace'
import { database, source, position, locations } from './documents'
import type { Query } from './protocol'

/** 单个标准流会话。启动后等待握手，退出、协议错误和超时都必须释放等待者。 */
export function connect(command: string, args: string[], cwd: string, timeout = 5000) {
  const child = spawn(command, args, { cwd, windowsHide: true, shell: false })
  let cancellation = Promise.resolve()
  const { sender, receiver } = CancellationStrategy.Message
  const rpc = createMessageConnection(child.stdout, child.stdin, undefined, {
    cancellationStrategy: {
      receiver,
      sender: {
        cleanup: sender.cleanup,
        sendCancellation(connection, id) {
          cancellation = sender.sendCancellation(connection, id)
          return cancellation
        }
      }
    }
  })
  const progress = new Set<string | number>()
  let detail = ''
  let failure: Error | undefined
  let closed = false
  let ready = false
  let stopping: Promise<void> | undefined
  const exited = new Promise<void>(resolve => child.once('close', code => {
    closed = true
    if (code !== 0 || !stopping) failure ??= new Error('clangd 异常退出 (' + code + ') ' + detail)
    rpc.dispose()
    resolve()
  }))
  function fail(error: Error) {
    failure ??= error
    rpc.dispose()
    child.stdin.destroy()
    if (child.pid && !closed && child.exitCode === null) child.kill()
  }
  child.on('error', fail)
  child.stderr.on('error', fail)
  child.stderr.on('data', chunk => { detail = (detail + chunk.toString()).slice(-300) })
  rpc.onError(([error]) => fail(error))
  rpc.onRequest('window/workDoneProgress/create', () => null)
  rpc.onNotification('$/progress', ({ token, value }) => {
    if (value.kind === 'begin') progress.add(token)
    if (value.kind === 'end') progress.delete(token)
  })
  rpc.listen()

  /** 服务可能不响应取消，调用方必须能立即结束等待。 */
  async function request(method: string, params: unknown, signal: AbortSignal, ms = timeout) {
    if (failure) throw failure
    signal.throwIfAborted()
    const token = new CancellationTokenSource()
    const limit = AbortSignal.any([signal, AbortSignal.timeout(ms)])
    let cancel: () => void
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => {
        reject(new Error(method + (signal.aborted ? ' 已取消' : ' 超时，请重试')))
        token.cancel()
      }
      limit.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([rpc.sendRequest<any>(method, params, token.token), aborted])
    } catch (error) {
      throw failure ?? error
    } finally {
      limit.removeEventListener('abort', cancel!)
      token.dispose()
    }
  }

  /** 给宿主停用的 2 秒窗口预留管道关闭时间，强制退出仅针对本次启动的进程。 */
  async function shutdown(deactivating: boolean) {
    if (closed || !child.pid) return
    try {
      if (ready && !failure) {
        const result = await request('shutdown', null, new AbortController().signal, 500)
        if (result !== null) throw new Error('shutdown 响应无效')
        await rpc.sendNotification('exit')
      }
    } finally {
      // 取消令牌会异步写入 $/cancelRequest，等待写队列推进后再送 EOF。
      await Promise.race([cancellation.catch(fail), pause(100, undefined, { ref: false })])
      child.stdin.end()
      // 后台索引在 Windows 上可能仍在落盘。仅宿主停用时受 2 秒回调预算限制。
      await Promise.race([exited, pause(deactivating ? 1000 : 6500, undefined, { ref: false })])
      if (!closed) {
        child.kill()
        await Promise.race([exited, pause(200, undefined, { ref: false })])
        throw new Error('clangd 未按期正常退出，请检查目标环境')
      }
    }
    if (failure) throw failure
  }

  return {
    request,
    notify: (method: string, params: unknown) => rpc.sendNotification(method, params),
    get dead() { return closed || !!failure },
    get indexing() { return progress.size > 0 },
    stop: (deactivating = false) => stopping ??= shutdown(deactivating),
    async initialize(rootUri: string | null, signal: AbortSignal) {
      const info = await request('initialize', {
        processId: null, rootUri,
        capabilities: { general: { positionEncodings: ['utf-16'] }, window: { workDoneProgress: true } }
      }, signal, 15000)
      const caps = info?.capabilities
      if (!caps || typeof caps !== 'object' || (caps.positionEncoding && caps.positionEncoding !== 'utf-16')) {
        throw new Error('clangd 未协商可用的 UTF-16 能力')
      }
      ready = true
      await rpc.sendNotification('initialized', {})
      return { caps, version: typeof info.serverInfo?.version === 'string' ? info.serverInfo.version : null }
    }
  }
}

/** 显式路径只接受用户指定的 clangd 文件，不解析命令行或工程配置中的可执行文件。 */
function start(target: WorkspaceTarget, db?: string | null, executable = '') {
  const args = db === undefined ? ['--background-index=false', '--enable-config=false'] :
    ['--background-index', '-j=2', '--limit-results=100']
  if (db) args.push('--compile-commands-dir=' + db)
  const { wsl } = target
  const valid = wsl ? /^\/usr\/bin\/clangd(?:-\d+)?$/ : /^[a-z]:[\\/](?:[^\\/:*?"<>|]+[\\/])*clangd\.exe$/i
  if (typeof executable !== 'string' || (executable && !valid.test(executable))) {
    throw new Error('请填写可信的 clangd.exe 绝对路径或 /usr/bin/clangd 版本路径')
  }
  if (wsl) args.unshift('--distribution', wsl.distribution, '--cd', '/', '--exec', executable || '/usr/bin/clangd')
  return connect(wsl ? wsl.executable : executable || 'clangd.exe', args, target.systemRoot)
}

export async function checkClangd(row: Workspace, signal: AbortSignal, executable?: string) {
  const target = await resolveWorkspace(row, signal)
  signal.throwIfAborted()
  const client = start(target, undefined, executable)
  try {
    const { version } = await client.initialize(null, signal)
    return { environment: target.wsl?.distribution ?? 'Windows', version }
  } finally {
    await client.stop()
  }
}

/** 串行处理文档变更，保证一个查询对应一个磁盘快照。相同配置复用就绪进程。 */
export function createSessions(idleMs = 300000, launch = start) {
  let session: {
    key: string; client: ReturnType<typeof connect>; label: string; caps: any
    document?: Awaited<ReturnType<typeof source>>; version: number
  } | undefined
  let queue = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined

  async function release(deactivating = false) {
    clearTimeout(timer)
    const previous = session
    session = undefined
    if (!previous) return
    try {
      if (previous.document && !previous.client.dead) {
        await previous.client.notify('textDocument/didClose', { textDocument: { uri: previous.document.uri } })
      }
    } finally {
      await previous.client.stop(deactivating)
    }
  }

  function schedule<T>(work: () => Promise<T>) {
    const result = queue.then(work)
    // 单次失败由原调用者接收，后续请求仍可重试。
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  async function query(target: WorkspaceTarget, input: Query, signal: AbortSignal) {
    signal.throwIfAborted()
    const key = JSON.stringify([target.id, target.root, target.wsl?.distribution, input.directory, input.executable])
    if (session?.key !== key || session.client.dead) {
      await release()
      const db = await database(target, input.directory, signal)
      signal.throwIfAborted()
      const client = launch(target, db.directory, input.executable)
      try {
        const root = new URL('.', fileUri(target, 'compile_commands.json')).href
        const { caps } = await client.initialize(root, signal)
        session = { key, client, label: db.label, caps, version: 0 }
      } catch (error) {
        await client.stop()
        throw error
      }
    }
    const state = session
    const { client, caps } = state
    let raw
    if (input.kind === 'symbols') {
      if (!caps.workspaceSymbolProvider) throw new Error('服务不支持工作区符号')
      raw = await client.request('workspace/symbol', { query: input.name }, signal)
    } else {
      if (!caps.definitionProvider) throw new Error('服务不支持定义查询')
      const doc = await source(target, input.path, signal)
      const point = position(doc.text, input.line, input.column)
      const old = state.document
      const textDocument = { uri: doc.uri }
      if (old?.uri !== doc.uri) {
        if (old) await client.notify('textDocument/didClose', { textDocument: { uri: old.uri } })
        state.document = undefined
        await client.notify('textDocument/didOpen', { textDocument: { ...doc, version: ++state.version } })
      } else if (old.text !== doc.text) {
        const sync = caps.textDocumentSync?.change ?? caps.textDocumentSync
        if (sync !== 1 && sync !== 2) throw new Error('服务不支持文档同步')
        const lines = old.text.split(/\r\n?|\n/)
        const end = { line: lines.length - 1, character: lines[lines.length - 1].length }
        const range = sync === 2 ? { start: { line: 0, character: 0 }, end } : undefined
        await client.notify('textDocument/didChange', {
          textDocument: { ...textDocument, version: ++state.version }, contentChanges: [{ range, text: doc.text }]
        })
      }
      state.document = doc
      raw = await client.request('textDocument/definition', { textDocument, position: point }, signal)
    }
    signal.throwIfAborted()
    return { hits: locations(target, raw), database: state.label, indexing: client.indexing }
  }

  return {
    stop: (deactivating = false) => schedule(() => release(deactivating)),
    run: (target: WorkspaceTarget, input: Query, signal: AbortSignal) => schedule(async () => {
      clearTimeout(timer)
      try {
        return await query(target, input, signal)
      } finally {
        if (session) timer = setTimeout(() => {
          void schedule(release).catch(error => console.error('回收 clangd 失败', error))
        }, idleMs)
      }
    })
  }
}
