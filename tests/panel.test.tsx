import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from '../src/panel'
import * as entry from '../lib/worker.mjs'
import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'

// 显式设置 CLANGD 并准备 CMake 样例后才启动真实服务，默认测试不依赖本机工具链。
if (process.env.CLANGD) test('CMake 样例用真实 clangd 验证面板显示和打开目标', async () => {
  const root = resolve('tests/fixture')
  const opened: string[] = []
  const host = mockHost({results:{
    'workspace.list': {workspaces:[{id:'fixture',name:'fixture',path:root,
      kind:'folder',hostId:'local',branch:null}],truncated:false},
    'editor.open': async ({path}) => {
      opened.push(await readFile(resolve(root,path),'utf8'))
      return {opened:true}
    }
  }})
  const worker = await mountWorker(entry, {host})
  const bridge = mockHost({requests:Object.fromEntries(
    ['workspaces.list','semantic.query','file.open','semantic.stop'].map(method =>
      [method, input => worker.request(method,input)]))})
  const view = await mount(panel,{host:bridge})
  try {
    await view.press({text:'刷新工作区'})
    await view.select({label:'工作区'},'0')
    await view.type({label:'可信 clangd 路径'},process.env.CLANGD!)
    await view.type({label:'工作区相对路径'},'main.cpp')
    await view.press({text:'查找定义'})
    await view.press({text:'preferred/choice.h:1:1'})
    assert.ok(opened[0].includes('selected'))
    await view.type({label:'行'},'2',{replace:true})
    await view.type({label:/列（UTF/},'30')
    await view.press({text:'查找定义'})
    await view.press({text:'implementation.c:2:5'})
    assert.ok(opened[1].includes('return 42'))
    await view.press({text:'停止服务'})
    assert.deepEqual(view.errors,[])
  } finally {
    await view.unmount()
    await worker.deactivate()
  }
})

test('拒绝 workspace:write 时不打开文件', async () => {
  const host = mockHost({ capabilities:['workspace:read'], results:{
    'workspace.list': {workspaces:[{id:'demo',name:'demo',path:resolve('tests/fixture'),
      kind:'folder',hostId:'local',branch:null}],truncated:false}
  } })
  const worker = await mountWorker(entry, {host})
  try {
    await assert.rejects(worker.request('file.open',{workspaceId:'demo',path:'main.cpp'}))
    assert.equal(worker.refusals[0]?.method,'editor.open')
  } finally {
    await worker.deactivate()
  }
})

test('旧检索响应不能覆盖新结果，清空后可重新检索', async () => {
  const old = Promise.withResolvers<{ paths: string[]; total: number; fallback: boolean }>()
  const started = Promise.withResolvers<void>()
  const latest = Promise.withResolvers<void>()
  const host = mockHost({ requests: {
    'workspaces.list': () => ({ workspaces: [{id:'one',name:'demo',path:'C:/demo',hostId:null}], truncated:false, skipped:0 }),
    'headers.cancel': () => ({cancelled:true}),
    'headers.search': ({query}) => {
      if (query === 'old') {
        started.resolve()
        return old.promise
      }
      latest.resolve()
      return {paths:['new.h'],total:1,fallback:false}
    }
  } })
  const view = await mount(panel, { host })
  await view.press({text:'刷新工作区'})
  await view.select({label:'工作区'}, '0')
  const a = view.type({label:'搜索头文件'},'old')
  await started.promise
  const b = view.type({label:'搜索头文件'},'new',{replace:true})
  await latest.promise
  await new Promise(resolve => setImmediate(resolve))
  old.resolve({paths:['old.h'],total:1,fallback:false})
  await Promise.all([a,b])
  await view.settled()
  assert.ok(view.find({text:'new.h'}))
  assert.ok(!view.find({text:'old.h'}))
  await view.press({text:'清空'})
  assert.ok(!view.find({text:'new.h'}))
  assert.deepEqual(view.errors,[])
  await view.unmount()
})

test('检索同名头并按工作区打开，拒绝权限时显示失败', async () => {
  const files: string[] = []
  const host = mockHost({ requests: {
    'workspaces.list': () => ({ workspaces: [{id:'one', name:'demo', path:'C:/demo', hostId:'local'}], truncated:false, skipped:0 }),
    'headers.search': () => ({ paths: ['a/main.h','b/main.h'], total:2, fallback:false }),
    'file.open': ({path}) => {
      files.push(path)
      throw new Error('permission denied')
    },
    'semantic.query': () => ({ database:'build', indexing:true, hits:[{label:'外部位置',path:null}] })
  } })
  const view = await mount(panel, { host })
  await view.press({text:'刷新工作区'})
  await view.select({label:'工作区'}, '0')
  await view.type({label:'搜索头文件'}, 'main')
  await view.press({text:'b/main.h'})
  assert.deepEqual(files, ['b/main.h'])
  assert.ok(view.find({text:/打开失败/}))
  await view.press({text:'查找定义'})
  assert.ok(view.find({text:/正在索引/}))
  assert.ok(view.find({text:'外部位置'})?.disabled)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
