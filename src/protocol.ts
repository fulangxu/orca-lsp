// 保留宿主分配的完整身份，不能用名称或 Linux 路径推断发行版。
export type Workspace = {
  id: string
  name: string
  hostId: string | null
  path: string
}

export type Query = { workspaceId: string; directory: string; executable?: string } & (
  | { kind: 'symbols'; name: string }
  | { kind: 'definition'; path: string; line: number; column: number }
)
export type Hit = { path: string | null; label: string }

declare module 'orca' {
  interface PluginRequests {
    'semantic.query': {
      input: Query
      output: { hits: Hit[]; database: string; indexing: boolean }
    }
    'semantic.stop': { output: { stopped: true } }
    'worker.ping': { output: { reply: 'pong' } }
    'headers.search': {
      input: { workspaceId: string; query: string; refresh: boolean }
      output: { paths: string[]; total: number; fallback: boolean }
    }
    'headers.cancel': { output: { cancelled: boolean } }
    'clangd.check': {
      input: { workspaceId: string; executable?: string }
      output: { environment: string; version: string | null }
    }
    'workspaces.list': {
      output: { workspaces: Workspace[]; truncated: boolean; skipped: number }
    }
    'file.open': {
      input: { workspaceId: string; path: string }
      output: { opened: true }
    }
  }
}
