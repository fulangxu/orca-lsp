import { spawn } from 'node:child_process'
import { opendir } from 'node:fs/promises'
import { win32 } from 'node:path'
import type { WorkspaceTarget } from './workspace'

const header = /\.(?:h|hh|hpp|hxx|inc|inl)$/i
class EnumerationError extends Error {}
export type HeaderIndex = { paths: string[]; fallback: boolean }

/** 流式读取 NUL 分隔的相对路径。只保留头文件，不在内存累积整个工程的输出。 */
async function enumerate(target: WorkspaceTarget, git: boolean, signal: AbortSignal) {
  const { wsl, root } = target
  const args = git
    ? ['-c', 'core.fsmonitor=false', 'ls-files', '-co', '--exclude-standard', '-z', '--', '.']
    : ['.', '-name', '.git', '-prune', '-o', '-type', 'f', '-printf', '%P\\0']
  if (wsl) {
    args.unshift('--distribution', wsl.distribution, '--cd', root, '--exec',
      git ? '/usr/bin/git' : '/usr/bin/find')
  } else {
    // 避免在项目内查找 git.exe。
    args.unshift('-C', root)
  }
  signal.throwIfAborted()
  const child = spawn(wsl ? wsl.executable : 'git.exe', args, {
    cwd: target.systemRoot, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe']
  })
  return new Promise<string[]>((resolve, reject) => {
    const paths = new Set<string>()
    let tail = ''
    let error = ''
    child.on('error', reject)
    child.stdout.on('error', reject)
    child.stderr.on('error', reject)
    child.stderr.on('data', chunk => { error = (error + chunk.toString()).slice(-400) })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      const names = (tail + chunk).split('\0')
      tail = names.pop()!
      for (const name of names) {
        if (header.test(name) && !name.includes('\\')) paths.add(name)
      }
    })
    child.once('close', code => {
      if (code !== 0 || tail) reject(new EnumerationError(error || '文件枚举未正常结束'))
      else resolve([...paths])
    })
  })
}

/** Windows 普通目录逐个读取，不跟随目录链接。遇到不可读目录时向面板报告失败。 */
async function localHeaders(root: string, signal: AbortSignal): Promise<string[]> {
  const pending = ['']
  const paths: string[] = []
  while (pending.length) {
    signal.throwIfAborted()
    const prefix = pending.pop()!
    const directory = await opendir(win32.join(root, prefix))
    for await (const entry of directory) {
      signal.throwIfAborted()
      if (entry.isSymbolicLink() || entry.name.toLowerCase() === '.git') continue
      if (entry.isDirectory()) pending.push(prefix + entry.name + '/')
      else if (entry.isFile() && header.test(entry.name)) paths.push(prefix + entry.name)
    }
  }
  return paths
}

/** Git 不可用时显式标注普通遍历，取消请求不能触发第二次扫描。 */
export async function indexHeaders(target: WorkspaceTarget, signal: AbortSignal): Promise<HeaderIndex> {
  try {
    return { paths: await enumerate(target, true, signal), fallback: false }
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof EnumerationError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const paths = target.wsl
      ? await enumerate(target, false, signal)
      : await localHeaders(target.root, signal)
    return { paths, fallback: true }
  }
}

/** 优先匹配文件名，再匹配目录和按顺序出现的字符。各组只保留首屏所需的路径。 */
export function matchHeaders(index: HeaderIndex, query: string) {
  const needle = query.trim().replace(/\\/g, '/').toLowerCase()
  const groups: string[][] = [[], [], [], [], []]
  let total = 0
  for (const path of index.paths) {
    const lower = path.toLowerCase()
    const name = lower.slice(lower.lastIndexOf('/') + 1)
    let rank = 0
    if (name === needle) rank = 0
    else if (name.startsWith(needle)) rank = 1
    else if (name.includes(needle)) rank = 2
    else if (lower.includes(needle)) rank = 3
    else {
      let offset = 0
      for (const char of needle) {
        const at = lower.indexOf(char, offset)
        if (at < 0) { offset = -1; break }
        offset = at + char.length
      }
      if (offset < 0) continue
      rank = 4
    }
    total++
    if (groups[rank].length < 100) groups[rank].push(path)
  }
  // 给 Orca 消息封装留出余量，长路径不截断后用于打开。
  const paths: string[] = []
  let bytes = 0
  for (const path of groups.flat()) {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 1
    if (paths.length === 100 || bytes > 192 * 1024) break
    paths.push(path)
  }
  return { paths, total, fallback: index.fallback }
}
