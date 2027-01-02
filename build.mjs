import { build } from 'esbuild'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'

// 仅打包 Worker 和 JSON-RPC 依赖，面板由 Orca 原生组件编译器加载。
await build({
  entryPoints: ['src/worker.ts'], platform: 'node', target: 'node20', bundle: true,
  format: 'esm', outfile: 'lib/worker.mjs',
  banner: { js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);" }
})
const notices = await Promise.all(['License.txt', 'thirdpartynotices.txt'].map(name =>
  readFile('node_modules/vscode-jsonrpc/' + name, 'utf8')))
await writeFile('lib/NOTICE.txt', 'vscode-jsonrpc 10.0.2\n' + notices.join('\n'))
for (const dir of ['lib', 'src']) await mkdir('dist/' + dir, { recursive: true })
for (const file of ['orca-plugin.json','src/panel.tsx','src/protocol.ts','lib/worker.mjs','lib/NOTICE.txt','README.md']) {
  await copyFile(file, 'dist/' + file)
}
