# dsh-go-layout-guard

为特定 DSH 工作区布局定制的目录守卫，不是通用工具。

回合收尾时（`agent/turn-stopping`，边界提交前）检查本回合写了哪些路径：写到工作区根目录但不在白名单、或写到 `DSH-Go/` 顶层的非允许路径，就 steer 一条提示；每会话最多一次。

- host-only Cordis 插件，**无客户端、无原生 UI**；纯字符串 + 路径存在性判断，不调模型、不读文件内容、不联网、不删东西。
- 只对「本回合本会话」生效；子代理、被「停止」取消的回合不提示。

## 适用范围

默认规则对应某个工作区的目录规范（`docs/workspace-layout.md`）：根目录只允许 15 项，`DSH-Go/` 顶层只放 `*.md`、图片与 `chatbox-2026-11-21/`。换环境必须用工作区的 `tools/layout-rules.json` 覆盖；不承诺兼容其他目录习惯，0.x 版本可能随规范变化做 breaking change。

## 判据与默认值

- 判定数据：本回合的 `tool/call`——`write` / `edit` / `apply_patch` 的 `path`；`bash` 类命令里的 `>`、`>>`、`tee`、`cp` / `mv` / `install` 目标（引号感知的 shell 词法，且目标必须在回合结束时实际存在）。
- 根目录白名单（默认）：`AGENTS.md` `.gitignore` `.dsh` `.ref` `.secrets` `DSH-Go` `archive` `corpus` `docs` `node_modules` `projects` `tmp` `tools` `topics` `.git`
- `DSH-Go/` 顶层：允许 `*.md` 与图片（`.png` `.jpg` `.jpeg` `.webp` `.gif` `.svg` `.avif`），以及 `chatbox-2026-11-21/` 下的任意路径。
- 覆盖文件：`<工作区>/tools/layout-rules.json`，字段 `rootWhitelist[]`、`dshGoDirExceptions[]`、`dshGoFileExts[]`、`tmpTtlDays`、`bigFileMB`（后两项本钩子不读取）。文件不存在用默认值；解析失败只告警、不崩溃。
- 去重：每会话最多提示一次；本回合已被别的钩子 steer 过也跳过。
- 日志：`<会话工作区>/.dsh/logs/layout-guard.log`。`fired where=... path=... count=...` 是触发；`response outcome=still-misplaced|declined|text-only|silent` 是上一轮的结算。
- 开关：`LAYOUT_GUARD=0` 整插件停用；`LAYOUT_GUARD_DEBUG=1` 记 `skip` 原因。

## 隐私与边界

不联网、不上报、不读文件内容（只看路径字符串与 `tools/layout-rules.json`）；日志只写本地 `.dsh/logs/`；不移动、不删除任何文件。按现状提供（MIT），不承诺维护与兼容。

## 安装（npm）

```sh
dsh plugin --profile web add dsh-go-layout-guard
```

或在 App 的插件安装输入框填 `dsh-go-layout-guard@0.1.1`。装完**重启引擎**。手机端只收注册表纯 JS 包，本地目录 / `.tgz` 会报 `OHOS_PLUGIN_UNSUPPORTED`。

## 验证

1. 连续 3 轮故意在根目录新建文件 → 每轮最多 1 条提醒，路径正确；
2. 正常回合（只改 `tmp/`、`topics/`）→ 不提醒；
3. 子代理写文件 → 不提醒；
4. 删掉 `tools/layout-rules.json` 用默认值能跑；放一份改过的配置能生效；
5. `npm pack --dry-run` 的 files 里没有 `test/`、日志、个人路径；
6. 源码目录跑 `node test/layout-guard.test.mjs`，离线用例应全过（npm 包不含 `test/`）。

## 已知边界

- 只识别「路径直接出现在参数/命令里」的写入；路径来自变量、`eval`、脚本内部拼装、`bash -c "…"` 嵌套命令时可能漏报（宁可漏报，不追求完备）。
- 每会话只提醒一次；第一次触发在很早的回合时，后面更严重的错放不会再提醒。
- 去重表在进程内；引擎重启后可能再提醒一次。

## 0.1.1（2026-12-01）

- 修复误报：`sed -i 's/^> 最后更新：…/> 最后更新：…/' topics/…/STATE.md` 把引号/替换表达式里的 `>` 当成了根目录重定向，报出 `最后更新：2026-11-30/>` 这种假路径。
- shell 解析改为引号感知的词法；`>` / `>>` / `tee` / `cp` / `mv` / `install` 的目标还要在回合结束时实际存在，才判违规。
- 新增 `test/layout-guard.test.mjs`，覆盖 sed 引号、真实重定向、`2>&1`、tee/cp/mv/install、白名单。

