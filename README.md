# C/C++ Navigator

独立社区插件，面向 Windows 上的 Orca 1.4.328 及以上版本，支持本机和运行中的 WSL 工作区。

## 安装与使用

在 Orca 插件设置中使用 Git URL `https://github.com/fulangxu/orca-lsp.git`，或执行以下命令。

```sh
orca plugin install https://github.com/fulangxu/orca-lsp.git
```

首次安装时核对插件标识 `fulangxu.cpp-navigator`、权限和来源，再按 Orca 返回的指纹确认。Git 仓库已包含运行产物，无需自行构建。

从源码构建需要 Node.js 22。运行 `npm ci` 和 `npm run build`，用 `orca plugin validate ./dist` 核对产物，在 Orca 的开发目录中添加 dist。不要同时加载根目录及 dist。仅批准可信来源。

1. 打开「C/C++ 索引」，刷新并选择工作区。若 WSL 被跳过，先在 Orca 连接对应主机再刷新。
2. 输入头文件名或路径，例如 timer。优先使用 Git 的已跟踪和未忽略文件，失败时遍历目录。匹配 h、hh、hpp、hxx、inc、inl，最多显示 100 条。点击打开，文件变化后刷新索引。此步骤不需要 clangd。
3. 语义查询使用 Windows PATH 中的 clangd.exe，或输入可信的绝对路径。WSL 使用 /usr/bin/clangd，也可填写 /usr/bin/clangd-14 等版本路径。检查连接只验证握手，会结束原会话。
4. 编译目录可留空，按根目录、build 顺序寻找 compile_commands.json。显式输入工作区相对目录，例如 out/debug，根目录填 .。不自动构建工程。缺失数据库时仍可使用 clangd 的默认参数或 .clangd，交叉编译和全局符号可能不完整。更新数据库后停止服务再查询。
5. 在相对路径框填已保存的 UTF-8 源码路径，例如 src/main.cpp。输入行号并留空列号解析 #include，或指定符号所在行列查询定义。行列从 1 开始，列按 UTF-16 计。符号名可独立查询。外部位置只展示，工作区结果点击打开文件，Orca 接口不支持保证定位光标。
6. 初次建立索引期间可重试。查询超时为 5 秒，启动超时 15 秒，闲置 5 分钟释放。点击停止服务或卸载插件结束会话。一次只保留一个语义会话，多个面板可能相互取消查询。

## 权限和限制

插件 Worker 以宿主用户权限运行。workspace:read 用于工作区列表，workspace:write 用于 editor.open，宿主授予的范围比实际使用更广。只对可信工程启用语义查询，clangd 会读取配置、源码与依赖，并可能生成磁盘缓存。不自动安装工具，不上传工程，不使用 query-driver。源文件上限 8 MiB，数据库上限 128 MiB。清除开发目录注册即可停用，不会删除已有的索引缓存。

## 复现与限制

在 Windows PowerShell 中将 `$bin` 指向同一套 LLVM 的 bin 目录，用正斜杠分隔。需要 CMake、Ninja、Git 及正在运行的 Orca。以下命令只配置测试工程，不运行目标程序。

```powershell
$env:CLANGD = "$bin/clangd.exe"
cmake -S tests/fixture -B tests/fixture/build -G Ninja "-DCMAKE_C_COMPILER=$bin/clang.exe" "-DCMAKE_CXX_COMPILER=$bin/clang++.exe" -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY
node tests/verify.mjs
orca plugin test .
```

手动复核时，在 Orca 选择 tests/fixture 文件夹，输入 main.cpp。第 1 行列留空应选中 preferred/choice.h，第 2 行第 30 列应在索引就绪后找到 implementation.c 第 2 行第 5 列。若只看到声明，等索引完成后重试。测试入口设置 CLANGD 后会使用真实服务，否则只执行不依赖 clangd 的面板测试。

仅本项目的指定验证环境可附加 `--wsl` 运行 tests/verify.mjs。先设置环境变量 `LUCKFOX_ROOT` 和 `LUBANCAT_ROOT`，分别填写 Ubuntu 22.04 和 26.04 内的工程绝对路径。此脚本使用真实 Worker 和 clangd，模拟工作区列表，每个环境执行 30 次定义查询，输出耗时及峰值内存。测试数据与路径不随 dist 分发。

## 验证与分发

运行 `npm test`、`orca plugin test .`、`orca plugin check ./dist` 和 `orca plugin inspect ./dist`。构建不会清除 dist 中已有的多余文件，分发前核对目录。lib/worker.mjs 由源码生成，依赖许可保存在 lib/NOTICE.txt。项目自身许可证需仓库所有者确定。发布前核对 Orca 社区收录政策、根清单和已提交的运行产物，版本标签应与清单匹配，仓库主题为 orca-plugin。
