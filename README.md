# dsh-go-layout-guard

为特定 DSH 工作区布局定制的目录守卫，不是通用工具。

回合收尾时（`agent/turn-stopping`，边界提交前）检查本回合写了哪些路径：写到工作区根目录但不在白名单、或写到 `DSH-Go/` 顶层的非允许路径，就 steer 一条提示；每会话最多一次。

- host-only Cordis 插件，**无客户端、无原生 UI**；纯字符串 + 路径存在性判断，不调模型、不读文件内容、不联网、不删东西。
- 只对「本回合本会话」生效；子代理、被「停止」取消的回合不提示。

## 适用范围

默认规则对应某个工作区的目录规范（`docs/workspace-layout.md`）：根目录只允许 16 项，`DSH-Go/` 顶层只放 `*.md`、图片与 `chatbox-2026-11-21/`。换环境必须用工作区的 `tools/layout-rules.json` 覆盖；不承诺兼容其他目录习惯，0.x 版本可能随规范变化做 breaking change。

## 判据与默认值

- 判定数据：本回合的 `tool/call`——`write` / `edit` 的 `path`；`apply_patch` 补丁文本里的 `*** Add File:` / `*** Update File:` / `*** Move to:`；`bash` 类命令里的：
  - 重定向与管道：`>`、`>>`、`tee`、`cp` / `mv` / `install`；
  - 命令参数：`mkdir`、`sed -i`、`curl -o`、`wget -O`、`dd of=`、`tar -C`、`unzip -d`；
  - 代码写入：`open('…','w'|'a'|'x'|'r+')`、`Path('…').write_text/open`、`writeFile*` / `appendFile*` / `createWriteStream`、`shutil.copy*` / `move` 的目标。
  - 引号感知的词法，且目标必须在回合结束时实际存在（写了又移走、删掉的不算）。
- 根目录白名单（默认）：`AGENTS.md` `.gitignore` `.dsh` `.ref` `.secrets` `DSH-Go` `archive` `corpus` `docs` `node_modules` `projects` `relay` `tmp` `tools` `topics` `.git`
- `DSH-Go/` 顶层：允许 `*.md` 与图片（`.png` `.jpg` `.jpeg` `.webp` `.gif` `.svg` `.avif`），以及 `chatbox-2026-11-21/` 下的任意路径。
- 覆盖文件：`<工作区>/tools/layout-rules.json`，字段 `rootWhitelist[]`（整表覆盖）、`rootWhitelistAdd[]`（与默认值合并）、`factPaths[]`（事实落点，自动并入白名单，与交接提示插件同源）、`dshGoDirExceptions[]`、`dshGoFileExts[]`、`tmpTtlDays`、`bigFileMB`（后两项本钩子不读取）。文件不存在用默认值；解析失败只告警、不崩溃。
- 去重：**每路径最多提示一次**（同一会话里提示过的路径不再重复打扰，新出现的违规路径仍提示）；同一回合只提示一次。
- 建议落点：文案里的「可移到 X/」取自 **白名单 ∩ 工作区实际存在 ∩ 候选表**（`tmp` `projects` `corpus` `docs` `archive` `analysis` `research` `skills` `dev-docs`），不会推荐工作区没有的目录；`DSH-Go/` 只提「顶层 .md/.png 等文件」，子目录要登记 `dshGoDirExceptions`。
- 日志：`<会话工作区>/.dsh/logs/layout-guard.log`。`fired where=... path=... count=...` 是触发；`response sid=... outcome=still-misplaced|resolved|declined` 是上一轮的结算（按磁盘现状判断，不是重扫旧调用）。
- 开关：`LAYOUT_GUARD=0` 整插件停用；`LAYOUT_GUARD_DEBUG=1` 记 `skip` 原因。

## 隐私与边界

不联网、不上报、不读文件内容（只看路径字符串与 `tools/layout-rules.json`）；日志只写本地 `.dsh/logs/`；不移动、不删除任何文件。按现状提供（MIT），不承诺维护与兼容。

## 安装（npm）

```sh
dsh plugin --profile web add dsh-go-layout-guard
```

或在 App 的插件安装输入框填 `dsh-go-layout-guard@0.1.6`。装完**重启引擎**。手机端只收注册表纯 JS 包，本地目录 / `.tgz` 会报 `OHOS_PLUGIN_UNSUPPORTED`。

## 验证

1. 连续 3 轮故意在根目录新建文件 → 每轮最多 1 条提醒，路径正确；
2. 正常回合（只改 `tmp/`、`topics/`）→ 不提醒；
3. 子代理写文件 → 不提醒；
4. 删掉 `tools/layout-rules.json` 用默认值能跑；放一份改过的配置能生效；
5. `npm pack --dry-run` 的 files 里没有 `test/`、日志、个人路径；
6. 源码目录跑 `node test/layout-guard.test.mjs`，离线用例应全过（npm 包不含 `test/`）。

## 已知边界

- 路径来自变量、`eval`、脚本内部拼装、`bash -c "…"` 嵌套命令时仍可能漏报（宁可漏报，不追求完备）；写成变量的 `curl -o "$OUT"` 同理。
- 每路径只提醒一次；同一路径不再重复，但**新路径**会再次提醒。去重表只记路径字符串，不记内容。
- 去重表在进程内；引擎重启后可能再提醒一次。

## 0.1.6（2026-12-13）

- 去重粒度由「每会话一次」改为「**每路径一次**」：同一路径不重复打扰，但模型换个目录继续错放时仍会收到提醒。同回合仍只提示一次（steering 后会再进一次 turn-stopping）。
- 去重表上限 200 条，长会话不会无限增长。

## 0.1.5（2026-12-13）

- 建议落点改为动态：白名单 ∩ 实际存在 ∩ 候选表；不再硬编码 `projects/`、`corpus/`（手机工作区没有这两个目录）。
- `DSH-Go/` 建议措辞改准：只提顶层 `.md/.png` 等文件，子目录需 `dshGoDirExceptions`（原文案"放进 DSH-Go/"对自己判违规的子目录也成立，会误导）。
- `response` 日志补 `sid=`，可按会话/工作区归因。
- 头部注释删掉"本回合已被别的钩子 steer 过的不提示"——该行为 0.1.2 就已解耦（与 handoff-nudge 各自独立判定），注释是旧承诺。
- 新增 `factPaths[]`：`tools/layout-rules.json` 里声明的事实落点（交接提示插件认的目录）自动并入白名单，写一处两插件同源，不再出现「A 判已落盘、B 判违规」。
- 补 `state.mjs init|append` 的落点解析（电脑端交接钩子推荐的命令）：按 `--slug` / `--dir` 推出 `analysis/<slug>/STATE.md`（只认 `--flag value`）。

## 0.1.2（2026-12-05）

- 补 `apply_patch` 解析：`*** Add/Update File:` 与 `*** Move to:` 也算写目标（`Delete` 不算）。
- 写目标扩齐：`open(…,'w'|'a'|'x'|'r+')`、`Path(...).write_text`、`writeFile*`/`appendFile*`/`createWriteStream`、`sed -i`、`curl -o`、`wget -O`、`dd of=`、`mkdir`、`tar -C`、`unzip -d`。
- 所有写目标（不只 shell）都要求回合结束时仍然存在，修「写了又 `mv` 走仍报」。
- 结算改为按 `lastFired.paths` 查磁盘现状，`outcome` 才有 `resolved`；原先重扫 fired 回合必然 `still-misplaced`。
- 白名单补 `relay`（relay 技能要求建的目录），并支持 `rootWhitelistAdd` 与默认值合并，避免整表替换后漂移。
- heredoc 正文不再当命令解析；与 handoff-nudge 的 `already-steered` 解耦（两者职责不同，不再互相吞提示）。

## 0.1.1（2026-12-01）

- 修复误报：`sed -i 's/^> 最后更新：…/> 最后更新：…/' topics/…/STATE.md` 把引号/替换表达式里的 `>` 当成了根目录重定向，报出 `最后更新：2026-11-30/>` 这种假路径。
- shell 解析改为引号感知的词法；`>` / `>>` / `tee` / `cp` / `mv` / `install` 的目标还要在回合结束时实际存在，才判违规。
- 新增 `test/layout-guard.test.mjs`，覆盖 sed 引号、真实重定向、`2>&1`、tee/cp/mv/install、白名单。

