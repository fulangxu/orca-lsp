import { readFile, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { checkedFile, fileUri, relativeFromUri, type WorkspaceTarget } from './workspace'
import type { Hit } from './protocol'

/** Windows 只通过明确的发行版读取 Linux 文件，传给 clangd 的仍为 Linux 路径。 */
function diskPath(target: WorkspaceTarget, name: string): string {
  return target.wsl
    ? win32.join('\\\\wsl.localhost', target.wsl.distribution, target.root, name)
    : win32.join(target.root, name)
}

/** 显式路径限定在当前工程内。无数据库时允许 clangd 使用自身的默认编译参数。 */
export async function database(target: WorkspaceTarget, requested: string, signal: AbortSignal) {
  const explicit = requested.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (requested.trim() && !explicit) throw new Error('请使用相对目录，根目录填 .')
  const candidates = explicit ? [explicit] : ['.', 'build']
  for (const dir of candidates) {
    const name = dir === '.' ? 'compile_commands.json' : dir + '/compile_commands.json'
    fileUri(target, name)
    const file = diskPath(target, name)
    try {
      const info = await stat(file)
      if (info.size > 128 * 1024 * 1024) throw new Error('编译数据库超过 128 MiB，请选择较小的构建目录')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (explicit) throw new Error('未找到 ' + name + '，请检查编译目录')
      continue
    }
    await checkedFile(target, name, signal)
    const data = JSON.parse((await readFile(file, { encoding: 'utf8', signal })).replace(/^\uFEFF/, ''))
    if (!Array.isArray(data) || !data.length || !data.every(row =>
      typeof row?.file === 'string' && row.file && typeof row.directory === 'string' && row.directory &&
      ((typeof row.command === 'string' && row.command.trim()) ||
       (Array.isArray(row.arguments) && row.arguments.length && row.arguments.every((v: unknown) => typeof v === 'string'))))) {
      throw new Error(name + ' 格式无效，请检查编译命令')
    }
    return { directory: (target.wsl ? posix : win32).join(target.root, dir), label: name }
  }
  return { directory: null, label: '未发现编译数据库，请指定编译目录。结果可能不完整' }
}

/** 只读取已保存的 C/C++ 文本。限制单文档大小以避免阻塞插件进程。 */
export async function source(target: WorkspaceTarget, input: string, signal: AbortSignal) {
  if (!/\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inc|inl)$/i.test(input)) throw new Error('请输入 C/C++ 源文件或头文件')
  const name = await checkedFile(target, input, signal)
  const file = diskPath(target, name)
  if ((await stat(file)).size > 8 * 1024 * 1024) throw new Error('源文件超过 8 MiB')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file, { signal }))
  return { uri: fileUri(target, name), text, languageId: name.endsWith('.c') ? 'c' : 'cpp' }
}

/** 面板行列从 1 起，列以 UTF-16 单元计。列留空时自动选中包含项。 */
export function position(text: string, line: number, column: number) {
  const value = text.split(/\r\n?|\n/)[line - 1]
  if (!Number.isSafeInteger(line) || value === undefined) throw new Error('行号超出文件范围')
  if (column === 0) {
    const include = /^\s*#\s*include\s*[<"](?=[^>"])/.exec(value)
    if (!include) throw new Error('该行没有可识别的包含项，请输入符号列号')
    column = include[0].length + 1
  }
  if (!Number.isSafeInteger(column) || column < 1 || column > value.length) throw new Error('列号超出该行范围')
  return { line: line - 1, character: column - 1 }
}

/** 统一普通位置、定义链接和工作区符号。外部头文件仅展示，不交给打开接口。 */
export function locations(target: WorkspaceTarget, result: unknown): Hit[] {
  const rows = result == null ? [] : Array.isArray(result) ? result : [result]
  return rows.slice(0, 100).map(row => {
    const location = row?.location ?? row
    const uri = location?.uri ?? location?.targetUri
    const start = (location?.range ?? location?.targetSelectionRange ?? location?.targetRange)?.start
    if (typeof uri !== 'string' || !Number.isSafeInteger(start?.line) || !Number.isSafeInteger(start?.character)
        || start.line < 0 || start.character < 0) throw new Error('clangd 返回的位置无效')
    let path: string | null = null
    try {
      path = relativeFromUri(target, uri)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      // 非工作区 URI 只保留原文，点击时不能被当成相对路径。
    }
    return { path, label: (typeof row.name === 'string' ? row.name + ' · ' : '') +
      (path ?? '外部位置 ' + uri) + ':' + (start.line + 1) + ':' + (start.character + 1) }
  })
}
