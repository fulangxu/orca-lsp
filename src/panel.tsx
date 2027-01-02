import { atom, Button, Heading, Input, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import type { Workspace, Hit, Query } from './protocol'

const rows = atom<Workspace[]>([])
const selected = atom('')
const filePath = atom('')
const busy = atom(false)
const notice = atom('请刷新工作区列表')
const feedback = atom('')
const diagnostic = atom('')
const directory = atom('')
const executable = atom('')
const symbolName = atom('')
const line = atom('1')
const column = atom('')
const hits = atom<Hit[]>([])
const semanticStatus = atom('')
const asking = atom(false)
let revision = 0

/** 输入或工作区改变后，作废此前查询。显式停止会释放索引进程。 */
async function invalidate(stop = false): Promise<void> {
  const ticket = ++revision
  set(hits, [])
  set(semanticStatus, '')
  set(asking, false)
  if (!stop) return
  try {
    await plugin.request('semantic.stop')
  } catch (error) {
    if (ticket === revision) set(semanticStatus, '停止失败：' + String(error))
  }
}

/** 查询只由点击触发，避免输入时自动启动工程索引。 */
async function lookup(kind: Query['kind']): Promise<void> {
  const key = read(selected)
  if (!key || read(busy)) return
  const ticket = ++revision
  const common = { workspaceId: read(rows)[Number(key)].id, directory: read(directory), executable: read(executable).trim() }
  const input: Query = kind === 'symbols'
    ? { ...common, kind, name: read(symbolName).trim() }
    : { ...common, kind, path: read(filePath), line: Number(read(line)), column: Number(read(column)) }
  set(hits, [])
  set(asking, true)
  set(semanticStatus, '正在查询 clangd…')
  try {
    const answer = await plugin.request('semantic.query', input, { timeoutMs: 60000 })
    if (ticket !== revision) return
    set(hits, answer.hits)
    const count = answer.hits.length
    set(semanticStatus, answer.database + ' · ' +
      (answer.indexing ? '正在索引，结果可能不完整' : '索引完整度未知') +
      (count ? ' · 显示 ' + count + ' 条，最多 100 条' : ' · 暂无匹配，可重试'))
  } catch (error) {
    if (ticket === revision) set(semanticStatus, '查询失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    if (ticket === revision) set(asking, false)
  }
}
const query = atom('')
const results = atom<string[]>([])
const page = atom(0)
const pageSize = 10
const searching = atom(false)
const summary = atom('')
let generation = 0

/** 清空或切换时立即撤下旧按钮，迟到的响应不能更新新工作区。 */
async function searchHeaders(value: string, refresh = false): Promise<void> {
  const ticket = ++generation
  const key = read(selected)
  const target = read(rows)[Number(key)]
  set(query, value)
  set(results, [])
  set(page, 0)
  set(summary, '')
  set(searching, false)
  try {
    if (!key || !target || !value.trim()) {
      await plugin.request('headers.cancel')
      return
    }
    set(searching, true)
    const result = await plugin.request('headers.search', {
      workspaceId: target.id, query: value, refresh
    }, { timeoutMs: 120000 })
    if (ticket !== generation) return
    set(results, result.paths)
    const count = result.total > result.paths.length
      ? '显示前 ' + result.paths.length + ' 条，共 ' + result.total + ' 条，请缩小范围'
      : result.total ? '找到 ' + result.total + ' 个头文件' : '未找到匹配的头文件'
    set(summary, count + (result.fallback ? ' · Git 不可用，已遍历普通目录' : ''))
  } catch (error) {
    if (ticket === generation) {
      set(summary, '检索请求失败：' + (error instanceof Error ? error.message : String(error)))
    }
  } finally {
    if (ticket === generation) set(searching, false)
  }
}

/** 切换工作区时丢弃旧路径与结果，避免跨主机误开同名文件。 */
function selectWorkspace(value: string): void {
  void invalidate(!!read(selected))
  set(directory, '')
  set(executable, '')
  set(symbolName, '')
  set(line, '1')
  set(column, '')
  if (read(query)) void searchHeaders('')
  set(selected, value)
  set(diagnostic, '')
  set(filePath, '')
  set(feedback, '')
}

/** 清除旧列表后请求当前快照，保留列表不完整的提示。 */
async function refresh(): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  selectWorkspace('')
  set(rows, [])
  set(notice, '正在读取工作区…')
  try {
    const result = await plugin.request('workspaces.list')
    set(rows, result.workspaces)
    set(notice, '可选工作区：' + result.workspaces.length +
      (result.truncated ? '，列表已截断' : '') +
      (result.skipped ? '，未响应或离线主机：' + result.skipped : ''))
  } catch (error) {
    set(notice, '读取失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    set(busy, false)
  }
}

/** 仅用户点击时请求打开，宿主确认后再显示成功。 */
async function openFile(path = read(filePath)): Promise<void> {
  const key = read(selected)
  const target = read(rows)[Number(key)]
  if (read(busy) || !key || !target || !path.trim()) return
  set(busy, true)
  set(feedback, '正在打开…')
  try {
    const result = await plugin.request('file.open', { workspaceId: target.id, path })
    set(feedback, result?.opened ? '已打开：' + path : '宿主未确认打开')
  } catch (error) {
    set(feedback, '打开失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    set(busy, false)
  }
}

const checking = atom(false)
const status = atom('尚未检查 Worker 连接')

/** 只发送工作区标识，执行环境由 Worker 根据宿主的新快照确定。 */
async function checkServer(): Promise<void> {
  const key = read(selected)
  const target = read(rows)[Number(key)]
  if (read(busy) || !key || !target) return
  set(busy, true)
  set(diagnostic, '正在检查 clangd…')
  try {
    const result = await plugin.request('clangd.check', { workspaceId: target.id, executable: read(executable).trim() })
    set(diagnostic, result.environment + ' · ' + (result.version || 'clangd') + ' 已完成握手并退出')
  } catch (error) {
    set(diagnostic, '检查失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    set(busy, false)
  }
}

/** 按需唤起 Worker，区分请求失败与响应不符合约定。 */
async function checkConnection(): Promise<void> {
  if (read(checking)) return
  set(checking, true)
  try {
    const answer = await plugin.request('worker.ping')
    set(status, answer?.reply === 'pong' ? 'Worker 已响应' : 'Worker 响应格式异常')
  } catch (error) {
    set(status, '连接失败：' + (error instanceof Error ? error.message : String(error)))
  } finally {
    set(checking, false)
  }
}

/** 展示最近一次通信检查结果，避免将 Worker 可达误报为索引就绪。 */
export default function Panel() {
  const pending = read(checking)
  const locked = read(busy)
  const key = read(selected)
  const workspaces = read(rows)
  const path = read(filePath)
  const term = read(query)
  const running = read(searching)
  const ticket = generation
  const version = revision
  const offset = read(page) * pageSize
  const files = read(results)
  return (
    <Stack gap="md">
      <Heading>C/C++ 索引</Heading>
      <Button disabled={locked} onPress={refresh}>刷新工作区</Button>
      <Text muted>{read(notice)}</Text>
      <Select
        label="工作区"
        placeholder="选择本机或 WSL 工作区"
        disabled={locked || !workspaces.length}
        value={key}
        options={workspaces.map((row, index) => ({
          value: String(index),
          label: (row.name + ' · ' + (row.hostId ?? 'local') + ' · ' + row.path).slice(0, 1024)
        }))}
        onChange={selectWorkspace}
      />
      <Input
        label="搜索头文件"
        type="search"
        placeholder="输入文件名或路径，例如 timer"
        value={term}
        maxLength={256}
        disabled={locked || !key}
        onChange={value => { void searchHeaders(value) }}
      />
      <Row gap="xs">
        <Button disabled={locked || running || !term.trim()} onPress={() => searchHeaders(term, true)}>
          刷新索引
        </Button>
        <Button variant="ghost" disabled={locked || !term} onPress={() => searchHeaders('')}>
          {running ? '取消' : '清空'}
        </Button>
      </Row>
      <Text muted>{running ? '正在检索头文件…' : read(summary)}</Text>
      {files.length > pageSize ? (
        <Row gap="xs">
          <Button variant="ghost" disabled={!offset} onPress={() => set(page, read(page) - 1)}>上一页</Button>
          <Text>{read(page) + 1} / {Math.ceil(files.length / pageSize)}</Text>
          <Button variant="ghost" disabled={offset + pageSize >= files.length}
            onPress={() => set(page, read(page) + 1)}>下一页</Button>
        </Row>
      ) : null}
      {files.slice(offset, offset + pageSize).map((item, index) => (
        <Button key={'file-' + (offset + index)} variant="ghost" disabled={locked} onPress={() => {
          if (ticket !== generation || read(busy)) return
          void invalidate()
          set(filePath, item)
          set(line, '1')
          set(column, '')
          return openFile(item)
        }}>{item}</Button>
      ))}
      <Input
        label="工作区相对路径"
        placeholder="include/main.h"
        disabled={locked || !key}
        value={path}
        onChange={value => {
          void invalidate()
          set(filePath, value)
          set(feedback, '')
        }}
      />
      <Button disabled={locked || !key || !path.trim()} onPress={() => openFile()}>打开文件</Button>
      <Text>{read(feedback)}</Text>
      <Heading>clangd 语义查询</Heading>
      <Text muted>仅对可信工程启用。读取已保存内容，可能生成索引缓存。</Text>
      <Input label="可信 clangd 路径" placeholder="默认使用 PATH 或 /usr/bin/clangd" value={read(executable)}
        onChange={value => { set(executable, value); set(diagnostic, ''); void invalidate() }} />
      <Input label="编译目录" placeholder="自动检查根目录和 build" value={read(directory)}
        onChange={value => { set(directory, value); void invalidate() }} />
      <Input label="工作区符号" placeholder="例如 timer_set" value={read(symbolName)} maxLength={256}
        onChange={value => { set(symbolName, value); void invalidate() }} />
      <Button disabled={locked || !key || !read(symbolName).trim()} onPress={() => lookup('symbols')}>查找符号</Button>
      <Text muted>使用上方相对路径。行列从 1 开始，列留空解析包含项。</Text>
      <Row gap="xs">
        <Input label="行" value={read(line)} onChange={value => { set(line, value); void invalidate() }} />
        <Input label="列（UTF-16）" value={read(column)} onChange={value => { set(column, value); void invalidate() }} />
      </Row>
      <Row gap="xs">
        <Button disabled={locked || !key || !path.trim()} onPress={() => lookup('definition')}>查找定义</Button>
        <Button variant="ghost" onPress={() => invalidate(true)}>{read(asking) ? '取消查询' : '停止服务'}</Button>
      </Row>
      <Text>{read(semanticStatus)}</Text>
      {read(hits).map((hit, index) => (
        <Button key={'hit-' + index} variant="ghost" disabled={locked || !hit.path} onPress={() => {
          if (!hit.path || version !== revision || read(busy)) return
          return openFile(hit.path)
        }}>{hit.label}</Button>
      ))}
      <Button disabled={locked || !key} onPress={checkServer}>检查 clangd</Button>
      <Text muted size="xs">仅在可信环境中使用。检查会短暂启动 clangd，不建立项目索引。</Text>
      <Text>{read(diagnostic)}</Text>
      <Text>{pending ? '正在等待 Worker 响应…' : read(status)}</Text>
      <Button disabled={pending} onPress={checkConnection}>检查 Worker 连接</Button>
    </Stack>
  )
}
