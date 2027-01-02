import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Workspace } from './protocol'

const run = promisify(execFile)

// root 使用目标系统的路径。相同的 Linux URI 只能由产生它的工作区会话解释。
export type WorkspaceTarget = {
  id: string
  root: string
  systemRoot: string
  wsl: { executable: string; distribution: string } | null
}

/** 操作前重新查询宿主，禁止用面板传入的根路径或发行版替代宿主身份。 */
export async function currentWorkspace(orca: OrcaWorkerApi, id: string): Promise<Workspace> {
  if (typeof id !== 'string' || !id) throw new Error('请选择工作区')
  const { workspaces } = await orca.host.call('workspace.list')
  const row = workspaces.find(item => item.id === id)
  if (!row) throw new Error('工作区不可用，请刷新列表后重试')
  return row
}

/** 解析原生 Windows、两种 WSL UNC 或 Orca WSL 主机路径。离线时不改用默认环境。 */
export async function resolveWorkspace(row: Workspace, signal: AbortSignal): Promise<WorkspaceTarget> {
  signal.throwIfAborted()
  const systemRoot = process.env.SystemRoot
  if (process.platform !== 'win32' || !systemRoot) throw new Error('需要 Windows 桌面宿主')
  if (row.path.startsWith('/') && !row.path.startsWith('//') && row.path.includes('\\')) {
    throw new Error('无法无损映射包含反斜杠的 Linux 根路径')
  }
  const path = row.path.replace(/\\/g, '/')
  const unc = /^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(\/.*)?$/i.exec(path)
  const remote = /^runtime:wsl%3A(.+)$/i.exec(row.hostId ?? '')
  if (row.hostId && row.hostId !== 'local' && !remote) throw new Error('不支持此远程主机')
  if (!remote && !unc) {
    if (!/^[a-z]:\//i.test(path)) throw new Error('无法确认本机工作区')
    return { id: row.id, root: win32.normalize(path), systemRoot, wsl: null }
  }

  const distro = remote ? decodeURIComponent(remote[1]) : unc?.[1]
  if (!distro) throw new Error('缺少 WSL 发行版标识')
  const root = unc ? unc[2] || '/' : path
  if (!root.startsWith('/') || root.startsWith('//') || root.split('/').includes('..') ||
      (unc && unc[1].toLowerCase() !== distro.toLowerCase())) {
    throw new Error('WSL 主机与工作区路径不一致')
  }
  const executable = win32.join(systemRoot, 'System32', 'wsl.exe')
  const { stdout } = await run(executable, ['--list', '--running', '--quiet'], {
    encoding: 'buffer', windowsHide: true, timeout: 3000, signal
  })
  const names = stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8').split(/\r?\n/)
  const distribution = names.map(line => line.trim()).find(name => name.toLowerCase() === distro.toLowerCase())
  if (!distribution || distribution.startsWith('-')) throw new Error('目标发行版未运行或无法识别')
  return { id: row.id, root: posix.normalize(root), systemRoot, wsl: { executable, distribution } }
}

/** Orca 只接收工作区相对路径。拒绝空段、父目录、设备名和 Windows 路径别名。 */
function relativeFile(input: string, windows: boolean): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请输入文件路径')
  const path = input.replace(/\\/g, '/')
  const parts = path.split('/')
  if (/[:\0]/.test(path) || parts.some(part => !part || part === '.' || part === '..') ||
      (windows && parts.some(part => /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))) {
    throw new Error('请使用工作区内的相对路径，例如 include/main.h')
  }
  return path
}

/** 将相对文件名转换为目标 clangd 的 URI，避免 Windows 把 Linux 路径补上盘符。 */
export function fileUri(target: WorkspaceTarget, input: string): string {
  const path = relativeFile(input, !target.wsl)
  if (!target.wsl) return pathToFileURL(win32.join(target.root, path)).href
  return 'file://' + posix.join(target.root, path).split('/').map(encodeURIComponent).join('/')
}

/** 将本会话的文件 URI 还原为候选相对路径。此处仅做词法检查，打开前仍须核对真实路径。 */
export function relativeFromUri(target: WorkspaceTarget, uri: string): string {
  const url = new URL(uri)
  if (url.protocol !== 'file:' || url.host || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) {
    throw new Error('不支持该文件 URI')
  }
  const absolute = target.wsl ? decodeURIComponent(url.pathname) : fileURLToPath(url)
  const path = target.wsl
    ? posix.relative(target.root, absolute)
    : win32.relative(target.root, absolute)
  return relativeFile(path, !target.wsl)
}

/** 在目标系统解析根目录与文件的真实路径，避免链接或相似目录前缀绕过工作区边界。 */
export async function checkedFile(target: WorkspaceTarget, input: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const path = relativeFile(input, !target.wsl)
  const { root, wsl } = target
  if (wsl) {
    // 用 NUL 分隔，保留文件名中的换行。-e 要求所有路径段已存在。
    const args = ['--distribution', wsl.distribution, '--cd', '/', '--exec']
    const options = { windowsHide: true, timeout: 3000, signal }
    const { stdout } = await run(wsl.executable, [
      ...args, '/usr/bin/realpath', '-ez', '--', root, posix.join(root, path)
    ], options)
    const [base, file] = stdout.split('\0')
    if (!base?.startsWith('/') || !file?.startsWith('/') || file.includes('\\')) {
      throw new Error('无法确认 Linux 文件真实路径')
    }
    relativeFile(posix.relative(base, file), false)
    // 沿已确认的真实路径读取元数据，避免每次查询再启动第二个 Linux 进程。
    if (!(await stat(win32.join('\\\\wsl.localhost', wsl.distribution, file))).isFile()) {
      throw new Error('目标不是普通文件')
    }
  } else {
    const [base, file] = await Promise.all([realpath(root), realpath(win32.join(root, path))])
    // 真实路径按完整目录段比较，避免将大小写敏感目录的同名兄弟目录视作根目录。
    const prefix = base.endsWith('\\') ? base : base + '\\'
    if (!file.startsWith(prefix)) throw new Error('目标文件位于工作区外')
    if (!(await stat(file)).isFile()) throw new Error('目标不是普通文件')
  }
  signal.throwIfAborted()
  return path
}
