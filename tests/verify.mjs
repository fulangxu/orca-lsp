// 使用发布版 Worker 和真实 clangd，宿主仅提供工作区快照，不修改 Orca 的工作区列表。
import activate, { deactivate } from '../lib/worker.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'

const rows = [
  { id: 'win', path: resolve('tests/fixture'), hostId: 'local', file: 'main.cpp', query: 'choice.h', line: 1, expected: 'preferred/choice.h', symbol: 'selected' },
  { id: '22', path: process.env.LUCKFOX_ROOT, hostId: 'runtime:wsl%3Aubuntu-22.04', file: '01_HelloWorld/HelloWorld.c', query: 'stdio.h', line: 1, expected: 'sysroot/usr/include/stdio.h', symbol: 'printf' },
  { id: '26', path: process.env.LUBANCAT_ROOT, hostId: 'runtime:wsl%3Aubuntu-26.04', file: 'ref_code/29_ioctl_timer/app2/ioctl.c', query: 'timerlib.h', line: 2, expected: 'app2/timerlib.h', symbol: 'timer_set' }
]
const handlers = new Map()
activate({ panels: { handle: (key, fn) => handlers.set(key, fn) }, host: {
  call: async method => { assert.equal(method, 'workspace.list'); return { workspaces: rows } }
} })
const context = { signal: new AbortController().signal, panel: { id: 'benchmark' } }
const call = (method, input) => handlers.get(method)(input, context)
const ms = start => Math.round(performance.now() - start)
try {
  if (process.argv.includes('--wsl')) {
    assert(rows.slice(1).every(row => row.path?.startsWith('/')), '请设置 LUCKFOX_ROOT 和 LUBANCAT_ROOT 为 Linux 绝对路径')
    const code = await build({entryPoints:['src/workspace.ts'],bundle:true,platform:'node',format:'esm',write:false})
    const api = await import('data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64'))
    const roots = await Promise.all(rows.slice(1).map(row => api.resolveWorkspace({...row,path:'/home/shared'},context.signal)))
    assert.notEqual(roots[0].wsl.distribution,roots[1].wsl.distribution)
    for (const [index,host] of ['wsl.localhost','wsl$'].entries()) {
      const path = '//' + host + '/' + roots[index].wsl.distribution + '/home/shared'
      const unc = await api.resolveWorkspace({id:roots[index].id,hostId:'local',path},context.signal)
      assert.deepEqual(unc,roots[index])
    }
  }
  for (const row of rows.filter(r => r.id === 'win' || process.argv.includes('--wsl'))) {
    const workspaceId = row.id
    const header = { workspaceId, query: row.query, refresh: true }
    const start = performance.now()
    const files = await call('headers.search', header)
    assert(files.paths.some(path => path.endsWith(row.expected)))
    const scan = ms(start)
    const data = { workspaceId, directory: '', executable: row.id === 'win' ? process.env.CLANGD : '',
      kind: 'definition', path: row.file, line: row.line, column: 0 }
    const first = performance.now()
    const result = await call('semantic.query', data)
    const cold = ms(first)
    console.log(row.id, { scan, cold, include: result.hits[0]?.label, db: result.database })
    assert(result.hits[0]?.path.endsWith(row.expected))
    if (row.id === 'win') {
      data.line = 2
      data.column = (await readFile('tests/fixture/main.cpp', 'utf8')).split('\n')[1].indexOf('selected') + 1
      for (let attempt = 0; attempt < 10; attempt++) {
        const answer = await call('semantic.query', data)
        if (answer.hits[0]?.path === 'implementation.c') {
          console.log('definition', answer.hits)
          break
        }
        if (attempt === 9) assert.fail(JSON.stringify(answer))
        await wait(250)
      }
    }
    const samples = []
    for (let n = 0; n < 30; n++) {
      const then = performance.now()
      const answer = await call('semantic.query', data)
      assert(answer.hits.length)
      samples.push(ms(then))
    }
    samples.sort((a,b) => a-b)
    const symbols = await call('semantic.query', { ...data, kind: 'symbols', name: row.symbol })
    if (row.id === 'win') assert(symbols.hits.some(hit => hit.label.includes('selected')))
    console.log({ p50: samples[14], p95: samples[28], symbols: symbols.hits.length,
      workerPeakKiB: process.resourceUsage().maxRSS })
    if (row.id !== 'win') {
      const pids = execFileSync('wsl.exe', ['-d', 'Ubuntu-' + row.id + '.04', '--exec', 'pgrep', '-f', '^/usr/bin/clangd --background-index'], {encoding:'utf8'})
      for (const pid of pids.trim().split('\n')) {
        if (/^\d+$/.test(pid)) console.log(execFileSync('wsl.exe', ['-d','Ubuntu-' + row.id + '.04','--','grep','VmHWM','/proc/' + pid + '/status'],{encoding:'utf8'}))
      }
    } else {
      console.log(execFileSync('powershell.exe', ['-NoProfile','-Command','Get-Process clangd | Select-Object Id,PeakWorkingSet64'],{encoding:'utf8'}))
    }
    await call('semantic.stop')
  }
} finally {
  await deactivate()
}
