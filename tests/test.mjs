import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import activate, { deactivate } from '../lib/worker.mjs'

// 直接编译生产源码，测试不需要向插件根写入额外入口。
const output = await build({ stdin: { contents: ['file-search','workspace','documents','clangd'].map(
  name => "export * from './src/" + name + "'").join('\n'), resolveDir: process.cwd() },
  bundle:true, write:false, platform:'node', format:'cjs' })
import { createRequire } from 'node:module'
const mod = {}
new Function('module','require',output.outputFiles[0].text)(mod,createRequire(import.meta.url))
const api = mod.exports
const signal = new AbortController().signal
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'orca-lsp-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const root = join(dir,'项目 100%')
  await mkdir(root)
  return { root, id:'id', systemRoot:process.env.SystemRoot, wsl:null }
}

test('路径、不同 WSL 身份、同名兄弟目录和停机', async t => {
  const win = await fixture(t)
  for (const item of [win, { ...win, root:'/home/u/项目 100%', wsl:{distribution:'A'} }]) {
    const path = '子目录/a #%.h'
    assert.equal(api.relativeFromUri(item,api.fileUri(item,path)),path)
    assert.throws(()=>api.fileUri(item,'../x.h'))
    assert.throws(()=>api.relativeFromUri(item,'file:///tmp/external.h'))
  }
  const row = {path:'/home/u/src',id:'a',hostId:'runtime:wsl%3AOrcaMissingDistro'}
  await assert.rejects(api.resolveWorkspace(row,signal), /未运行/)
  await assert.rejects(api.resolveWorkspace({...row,path:'//wsl.localhost/B/src'},signal),/不一致/)
  const outside=win.root+'-other'
  await mkdir(outside)
  await writeFile(join(outside,'secret.h'),'')
  await symlink(outside,join(win.root,'link'),'junction')
  await assert.rejects(api.checkedFile(win,'link/secret.h',signal),/工作区外/)
})

test('普通目录与 Git 枚举、刷新、取消、同名排序、空结果及上限', async t => {
  const target=await fixture(t)
  for (const dir of ['a','b']) {
    await mkdir(join(target.root,dir))
    await writeFile(join(target.root,dir,'timer.h'),'')
  }
  const first=await api.indexHeaders(target,signal)
  assert(first.fallback)
  assert.equal(api.matchHeaders(first,'tmr').total,2)
  assert.equal(api.matchHeaders(first,'b/timer.h').paths[0],'b/timer.h')
  assert.equal(api.matchHeaders(first,'nomatch').total,0)
  execFileSync('git',['init','-q',target.root])
  await writeFile(join(target.root,'new.hpp'),'')
  await writeFile(join(target.root,'.gitignore'),'b/\n')
  const next=await api.indexHeaders(target,signal)
  assert.equal(next.fallback,false)
  assert.deepEqual(next.paths.sort(),['a/timer.h','new.hpp'])
  assert.equal(api.matchHeaders({paths:Array.from({length:150},(_,i)=>i+'.h')},'.h').paths.length,100)
  await assert.rejects(api.indexHeaders(target,AbortSignal.abort()))
})

test('编译目录优先级、丢失和格式错误',async t=>{
  const target=await fixture(t)
  assert.equal((await api.database(target,'',signal)).directory,null)
  await assert.rejects(api.database(target,'missing',signal))
  await mkdir(join(target.root,'build'))
  for(const dir of ['','build']) await writeFile(join(target.root,dir,'compile_commands.json'),
    JSON.stringify([{file:'a.c',directory:target.root,command:'clang a.c'}]))
  assert.equal((await api.database(target,'',signal)).directory,target.root)
  assert.equal((await api.database(target,'build',signal)).directory,join(target.root,'build'))
  await writeFile(join(target.root,'build','compile_commands.json'),'[]')
  await assert.rejects(api.database(target,'build',signal),/格式/)
})

test('发布版 Worker 在刷新前复用快照，取消后不返回旧结果', async t => {
  const target=await fixture(t)
  const methods=new Map()
  const context={panel:{id:'search'},signal}
  activate({panels:{handle:(key,fn)=>methods.set(key,fn)},host:{
    call:async()=>({workspaces:[{id:target.id,hostId:'local',path:target.root}]})
  }})
  const search=refresh=>methods.get('headers.search')({workspaceId:target.id,query:'cache',refresh},context)
  try {
    assert.equal((await search(true)).total,0)
    await writeFile(join(target.root,'cache.h'),'')
    assert.equal((await search(false)).total,0)
    assert.equal((await search(true)).total,1)
    const pending=search(false)
    await methods.get('headers.cancel')(null,context)
    await assert.rejects(pending,/abort/i)
  } finally {
    await deactivate()
  }
})

test('UTF-16、包含项、外部位置、多个目标与无结果',async t=>{
  const target=await fixture(t)
  assert.deepEqual(api.position('中文😀symbol',1,5),{line:0,character:4})
  assert.equal(api.position('#include "a.h"',1,0).character,10)
  assert.throws(()=>api.position('abc',1,0))
  const range={start:{line:0,character:0}}
  const hits=api.locations(target,[{targetUri:api.fileUri(target,'a.h'),targetSelectionRange:range},
    {uri:'file:///Z:/sdk/file.h',range}])
  assert.deepEqual(hits.map(x=>x.path),['a.h',null])
  assert.deepEqual(api.locations(target,null),[])
})

test('模拟会话并发、保存同步、切换、异常与闲置回收',async t=>{
  const target=await fixture(t)
  const events=[]
  const sessions=api.createSessions(60,()=>{
    events.push('spawn')
    return {initialize:async()=>({caps:{definitionProvider:true,textDocumentSync:2}}),
      notify:async method=>events.push(method),request:async()=>null,stop:async()=>events.push('stop')}
  })
  const q={kind:'definition',path:'a.c',line:1,column:1,directory:''}
  await writeFile(join(target.root,'a.c'),'a')
  await Promise.all([sessions.run(target,q,signal),sessions.run(target,q,signal)])
  assert.equal(events.filter(e=>e==='spawn').length,1)
  await writeFile(join(target.root,'a.c'),'b')
  await sessions.run(target,q,signal)
  assert(events.includes('textDocument/didChange'))
  await sessions.run({...target,id:'b'},q,signal)
  assert(events.includes('stop'))
  await wait(120)
  assert.equal(events.filter(e=>e==='stop').length,2)
  await assert.rejects(sessions.run(target,q,AbortSignal.abort()))
  await sessions.stop()
})

test('模拟服务无响应、进程退出与不存在的可执行文件',async()=>{
  const stalled=api.connect(process.execPath,['-e','process.stdin.resume()'],process.cwd(),80)
  await assert.rejects(stalled.request('wait',{},signal),/超时/)
  await stalled.stop()
  const crashed=api.connect(process.execPath,['-e','process.exit(3)'],process.cwd())
  await assert.rejects(crashed.initialize(null,signal))
  await crashed.stop()
  const missing=api.connect('does-not-exist-orca-test.exe',[],process.cwd())
  await assert.rejects(missing.initialize(null,signal))
  await missing.stop()
})
