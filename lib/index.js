/**
 * dsh-go-layout-guard
 *
 * 回合收尾时的「目录守卫」：如果本回合把文件写到了工作区根目录（不在白名单里）
 * 或 DSH-Go/ 顶层的非允许路径，就在 agent/turn-stopping 边界提交前 steer 一条提示。
 *
 * 设计约束：
 * - 只做字符串/路径存在性判断，不调模型、不读文件内容、不联网、不删任何东西。
 * - 默认规则针对某个工作区的目录规范（docs/workspace-layout.md）；换环境用
 *   工作区的 tools/layout-rules.json 覆盖（rootWhitelist / dshGoDirExceptions /
 *   dshGoFileExts / tmpTtlDays / bigFileMB）。
 * - 每会话最多提示一次；子代理、被取消的回合不提示。
 * - 与 handoff-nudge 各自独立判定，不互相吞提示（0.1.2 起解耦）；同一个回合可能各收到一条。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const name = 'dsh-go-layout-guard'
export const inject = []

const ENABLED = process.env.LAYOUT_GUARD !== '0'
const DEBUG = process.env.LAYOUT_GUARD_DEBUG === '1'

const RULES_REL = 'tools/layout-rules.json'
const LOG_MAX = 4 * 1024 * 1024

const DEFAULT_ROOT_WHITELIST = [
  'AGENTS.md', '.gitignore', '.dsh', '.ref', '.secrets', 'DSH-Go', 'archive',
  'corpus', 'docs', 'node_modules', 'projects', 'relay', 'tmp', 'tools', 'topics', '.git',
]
const DEFAULT_DSHGO_DIR_EXCEPTIONS = ['chatbox-2026-11-21']
const DEFAULT_DSHGO_FILE_EXTS = ['.md', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif']

const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'ops_apply_patch'])
const SHELL_TOOLS = new Set(['bash', 'ops_bash', 'wsl_exec', 'docker_exec', 'docker_py', 'docker_script', 'pwsh'])
const PATH_FIELDS = ['path', 'file_path', 'filePath', 'target']
// apply_patch 的目标路径只写在补丁文本里（官方 schema 入参只有 input）。
const PATCH_FILE = /^\*\*\* (?:Add|Update) File: (.+)$/gm
const PATCH_MOVE = /^\*\*\* Move to: (.+)$/gm

const rulesCache = new Map() // 绝对路径 -> { mtimeMs, rules }

const brand = (s) => s
const userMessage = (text) => Object.freeze({
  id: brand(randomUUID()),
  role: 'user',
  content: Object.freeze([Object.freeze({ type: 'text', text })]),
  source: Object.freeze({ kind: 'user' }),
})

function snippet(s, n = 80) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : {}
  } catch { return {} }
}

function normalizeRules(raw = {}) {
  const arr = (v, fallback) => Array.isArray(v)
    ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : fallback
  const exts = arr(raw.dshGoFileExts, DEFAULT_DSHGO_FILE_EXTS)
    .map((e) => (e.startsWith('.') ? e : `.${e}`).toLowerCase())
  // 0.1.2：rootWhitelistAdd 与基础白名单合并，避免工作区新增合法目录（relay/ 等）
  // 时因为整表替换而漏配；rootWhitelist 仍可整表覆盖（旧配置继续生效）。
  const base = arr(raw.rootWhitelist, DEFAULT_ROOT_WHITELIST)
  const add = arr(raw.rootWhitelistAdd, [])
  // 0.1.3：factPaths 里声明的「事实落点」（交接提示插件认的目录）一律视为合法根目录，
  // 否则会出现「A 判已落盘、B 判违规」的漂移；两份判据从此读同一份 factPaths。
  const facts = arr(raw.factPaths, []).map((x) => x.replace(/^[./]+|[./]+$/g, ''))
  return {
    rootWhitelist: [...new Set([...base, ...add, ...facts])],
    dshGoDirExceptions: arr(raw.dshGoDirExceptions, DEFAULT_DSHGO_DIR_EXCEPTIONS),
    dshGoFileExts: exts,
  }
}

export function readRules(cwd) {
  const file = join(cwd, RULES_REL)
  try {
    const st = statSync(file)
    const hit = rulesCache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.rules
    const rules = normalizeRules(JSON.parse(readFileSync(file, 'utf8')))
    rulesCache.set(file, { mtimeMs: st.mtimeMs, rules })
    return rules
  } catch (e) {
    if (e?.code !== 'ENOENT' && DEBUG) {
      try { logFor(cwd, `rules-error ${snippet(e?.message || e, 120)}`) } catch { /* 忽略 */ }
    }
    return normalizeRules({})
  }
}

/** 把工具参数里的路径统一成相对 cwd 的正斜杠路径；越界或非路径返回 null。 */
export function toRel(cwd, p) {
  if (typeof p !== 'string') return null
  let s = p.trim().replace(/^["']|["']$/g, '')
  if (!s || s.startsWith('-')) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null
  if (s === '/dev/null' || s.startsWith('/dev/')) return null
  const abs = isAbsolute(s) ? s : resolve(cwd, s)
  const rel = relative(cwd, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/').replace(/^\.\//, '')
}

function tokenizeShell(cmd) {
  const tokens = []
  let cur = ''
  let quote = null
  let escaped = false
  const flush = () => {
    if (cur) {
      tokens.push({ type: 'word', value: cur })
      cur = ''
    }
  }
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (escaped) { cur += ch; escaped = false; continue }
    if (quote) {
      if (ch === '\\' && quote === '"') { escaped = true; continue }
      if (ch === quote) { quote = null; continue }
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '\\') { escaped = true; continue }
    if (/\s/.test(ch)) { flush(); continue }
    if (ch === '>') {
      flush()
      if (cmd[i + 1] === '>') { tokens.push({ type: 'op', value: '>>' }); i++ } else tokens.push({ type: 'op', value: '>' })
      continue
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      flush()
      tokens.push({ type: 'op', value: ch })
      if ((ch === '&' || ch === '|') && cmd[i + 1] === ch) i++
      continue
    }
    cur += ch
  }
  flush()
  return tokens
}

/** 去掉 heredoc 正文：`<<EOF … EOF` 之间是内容不是命令，不能当重定向解析。 */
function stripHeredocs(cmd) {
  if (!cmd.includes('<<')) return cmd
  const out = []
  let delim = null
  for (const line of String(cmd).split('\n')) {
    if (delim !== null) {
      if (line.trim() === delim) delim = null
      continue
    }
    out.push(line)
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line)
    if (m) delim = m[2]
  }
  return out.join('\n')
}

/** python / node 代码里的写调用：路径在实参里，不在命令行重定向里。 */
function codeWrites(cmd) {
  const out = []
  const push = (v) => { if (v && !out.includes(v)) out.push(v) }
  const pats = [
    // open('p','w'|'a'|'x'|'r+')、open('p', mode='a')
    /\bopen\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*(?:mode\s*=\s*)?['"](?:w|a|x|r\+)b?['"]/g,
    // Path('p').open('w') / Path('p').write_text(...)
    /\bPath\s*\(\s*(['"])([^'"\n]+)\1\s*\)\s*\.\s*(?:open\s*\(\s*['"](?:w|a|x|r\+)b?['"]|write_text|write_bytes)/g,
    // writeFile/appendFile/writeFileSync/appendFileSync/createWriteStream('p', …)
    /\b(?:writeFile|appendFile|writeFileSync|appendFileSync|createWriteStream)\s*\(\s*(['"])([^'"\n]+)\1/g,
    // shutil.copy/copyfile/move(src, 'dst') —— 取 dst
    /\bshutil\.(?:copy2?|copyfile|move)\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([^'"\n]+)\3/g,
  ]
  for (const re of pats) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(cmd))) push(m[3] ? m[4] : m[2])
  }
  return out
}

function shellTargets(cmd) {
  const tokens = tokenizeShell(stripHeredocs(cmd))
  const out = []
  const push = (v) => { if (v && !out.includes(v)) out.push(v) }
  const nextWord = (i) => (tokens[i + 1]?.type === 'word' ? tokens[i + 1].value : '')
  const wordsAfter = (i) => {
    const words = []
    for (let j = i + 1; j < tokens.length && tokens[j].type === 'word'; j++) words.push(tokens[j].value)
    return words
  }
  const flagValue = (i, flag) => {
    const words = wordsAfter(i)
    const k = words.indexOf(flag)
    if (k >= 0) return words[k + 1] || ''
    const eq = words.find((w) => w.startsWith(`${flag}=`))
    return eq ? eq.slice(flag.length + 1) : ''
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'op' && (t.value === '>' || t.value === '>>')) {
      const v = nextWord(i)
      // 跳过 2>&1 这类 fd 复制，避免把 "1" 当文件
      if (v && !v.startsWith('&') && !/^\d+$/.test(v)) push(v)
      continue
    }
    if (t.type !== 'word') continue
    const name = t.value
    if (name === 'tee') {
      const w = wordsAfter(i).find((x) => !x.startsWith('-'))
      if (w) push(w)
      continue
    }
    if (name === 'cp' || name === 'mv' || name === 'install') {
      const operands = wordsAfter(i).filter((w) => !w.startsWith('-'))
      if (operands.length >= 2) push(operands[operands.length - 1])
      continue
    }
    if (name === 'mkdir') {
      for (const w of wordsAfter(i)) if (!w.startsWith('-')) push(w)
      continue
    }
    if (name === 'sed') {
      const words = wordsAfter(i)
      if (!words.some((w) => w === '-i' || w.startsWith('--in-place'))) continue
      const operands = words.filter((w) => !w.startsWith('-'))
      if (operands.length) push(operands[operands.length - 1])
      continue
    }
    if (name === 'curl') {
      for (const flag of ['-o', '--output']) { const v = flagValue(i, flag); if (v) push(v) }
      continue
    }
    if (name === 'wget') {
      for (const flag of ['-O', '--output-document']) { const v = flagValue(i, flag); if (v) push(v) }
      continue
    }
    if (name === 'dd') {
      for (const w of wordsAfter(i)) if (w.startsWith('of=')) push(w.slice(3))
      continue
    }
    if (name === 'tar') {
      const v = flagValue(i, '-C') || flagValue(i, '--directory')
      if (v) push(v)
      continue
    }
    if (name === 'unzip') {
      const v = flagValue(i, '-d')
      if (v) push(v)
    }
  }
  return out
}

/** 从一次工具调用里抽出「本回合写到的路径」（相对 cwd 或原样，交给 toRel 归一）。 */
export function writeTargets(toolName, rawArgs) {
  const args = parseArgs(rawArgs)
  const out = []
  if (WRITE_TOOLS.has(toolName)) {
    for (const k of PATH_FIELDS) if (typeof args[k] === 'string') out.push(args[k])
    if (!out.length) {
      // apply_patch 的唯一入参是补丁全文，目标路径只写在文本里：
      //   *** Add File: x / *** Update File: x / *** Move to: y（Delete 不算落盘）
      const patch = typeof args.input === 'string' ? args.input
        : typeof args.patch === 'string' ? args.patch : ''
      if (patch) {
        for (const re of [PATCH_FILE, PATCH_MOVE]) {
          re.lastIndex = 0
          let m
          while ((m = re.exec(patch))) out.push(m[1].trim())
        }
      }
    }
    return out
  }
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = typeof args.command === 'string' ? args.command
      : typeof args.script === 'string' ? args.script
      : typeof args.code === 'string' ? args.code : ''
    if (!cmd) return out
    return [...shellTargets(cmd), ...codeWrites(cmd), ...stateTargets(cmd)]
  }
  return out
}

/**
 * 建议目录 = 白名单 ∩ 实际存在 ∩ 代码内候选表。
 * 别推荐工作区根本没有的目录（手机工作区就没有 projects/、corpus/）。
 */
export function suggestDirs(cwd, rules) {
  return ['tmp', 'projects', 'corpus', 'docs', 'archive', 'analysis', 'research', 'skills', 'dev-docs']
    .filter((d) => rules.rootWhitelist.includes(d) && existsSync(join(cwd, d)))
}

/**
 * `state.mjs init|append` 是电脑端交接钩子推荐的落盘命令，目标路径只藏在命令语义里；
 * 不解析它，用 state.mjs 落到根目录/越界目录的写入会被漏判。
 * 只认 `--flag value`（`--dir=tmp` 真实解析不认，属已知边界）。
 */
export function stateTargets(cmd) {
  const text = stripHeredocs ? stripHeredocs(String(cmd || '')) : String(cmd || '')
  if (!/\bstate\.mjs\s+(init|append)\b/.test(text)) return []
  const slug = (text.match(/--slug\s+([\w.\-\u4e00-\u9fa5]+)/) || [])[1]
  if (!slug) return []
  const dir = (text.match(/--dir\s+([\w.\-\u4e00-\u9fa5]+)/) || [])[1] || 'analysis'
  return [`${dir}/${slug}/STATE.md`]
}

/** 判定一个相对路径是否违反布局规范。 */
export function checkPath(rel, rules) {
  const segs = String(rel).split('/').filter(Boolean)
  if (!segs.length) return { ok: true }
  const first = segs[0]
  if (first === 'DSH-Go') {
    if (segs.length < 2) return { ok: true }
    const rest = segs.slice(1)
    const head = rest[0]
    if (rules.dshGoDirExceptions.includes(head)) return { ok: true }
    if (rest.length === 1 && rules.dshGoFileExts.some((ext) => head.toLowerCase().endsWith(ext))) {
      return { ok: true }
    }
    return { ok: false, where: 'DSH-Go/ 顶层', path: rel }
  }
  if (rules.rootWhitelist.includes(first)) return { ok: true }
  return { ok: false, where: '工作区根目录', path: rel }
}

function logFor(cwd, line) {
  const bases = [cwd, process.cwd()]
  for (const base of bases) {
    try {
      const dir = join(base, '.dsh', 'logs')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'layout-guard.log')
      try { if (statSync(file).size > LOG_MAX) writeFileSync(file, '') } catch { /* 首次写 */ }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
      return
    } catch { /* 换下一个 base */ }
  }
}

function ownEvents(session) {
  try { return typeof session?.ownEvents === 'function' ? session.ownEvents() : [] } catch { return [] }
}

function callsOfTurn(session, turn) {
  return ownEvents(session)
    .filter((e) => e?.type === 'tool/call' && Number(e?.data?.turn) === turn)
    .map((e) => ({ name: String(e?.data?.name || ''), args: e?.data?.arguments }))
}

function textOfTurn(session, turn) {
  const parts = []
  for (const e of ownEvents(session)) {
    if (e?.type !== 'assistant/message' || Number(e?.data?.turn) !== turn) continue
    const content = e?.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const b of content) if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n').trim()
}

export function apply(ctx) {
  /** sessionId -> { nudgedPaths, lastNudgeTurn, lastFired } */
  const state = new Map()
  const disposers = []

  const nudgedOf = (agent) => {
    const sid = agent?.session?.id
    if (!sid) return null
    const key = String(sid)
    let st = state.get(key)
    if (!st) {
      st = { nudgedPaths: new Set(), lastNudgeTurn: null, lastFired: null }
      state.set(key, st)
    }
    return st
  }

  disposers.push(ctx.on('agent/turn-stopping', async ({ agent, turn, signal } = {}) => {
    const sid = String(agent?.session?.id || '')
    const cwd = agent?.session?.header?.cwd || agent?.session?.cwd || process.cwd()
    const tag = `sid=${sid ? sid.slice(0, 22) : '?'} turn=${turn}`
    const skip = (reason) => { if (DEBUG) logFor(cwd, `skip reason=${reason} ${tag}`) }
    try {
      if (!ENABLED) return skip('disabled')
      if (signal?.aborted) return skip('aborted')
      const st = nudgedOf(agent)
      if (!st) return skip('no-session')
      const depth = agent?.session?.header?.delegationDepth ?? 0
      if (depth > 0) return skip('subagent')
      const t = Number(turn)
      if (!Number.isFinite(t)) return skip('bad-turn')

      // 结算上一次提示：按磁盘现状判断文件是否还留在错误位置
      // （模型是在下一回合才挪文件，重扫 fired 回合的调用不可能变，0.1.2 改按 lf.paths 查盘）
      if (st.lastFired) {
        const lf = st.lastFired
        const rules = readRules(cwd)
        const stillBad = (lf.paths || []).filter((p) => {
          const rel = toRel(cwd, p)
          return rel && existsSync(join(cwd, rel)) && !checkPath(rel, rules).ok
        })
        const replied = textOfTurn(agent.session, lf.turn)
        const outcome = stillBad.length ? 'still-misplaced'
          : /无需处理|不用处理|保持原位|就放这/.test(replied) ? 'declined'
          : 'resolved'
        logFor(cwd, `response sid=${sid.slice(0, 22)} turn=${lf.turn} outcome=${outcome} text=${JSON.stringify(snippet(replied, 120))}`)
        st.lastFired = null
      }

      // 同一回合只提示一次（steering 之后会话会再进一次 turn-stopping）
      if (st.lastNudgeTurn === t) return skip('same-turn')

      const rules = readRules(cwd)
      const bad = []
      for (const c of callsOfTurn(agent.session, t)) {
        for (const raw of writeTargets(c.name, c.args)) {
          const rel = toRel(cwd, raw)
          if (!rel) continue
          // 只认本回合结束后仍然存在的路径：写了又移走 / 删掉的不算错放，
          // 也能过滤掉引号或 heredoc 里被误当成重定向的文本。
          if (!existsSync(join(cwd, rel))) continue
          const verdict = checkPath(rel, rules)
          if (!verdict.ok && !bad.some((b) => b.path === verdict.path)) bad.push(verdict)
        }
      }
      if (!bad.length) return skip('no-violation')
      // 每路径只提示一次：提示过的路径不再重复打扰；但**新出现的**违规路径仍要提示
      // （0.1.5 及以前是整会话一条 `nudged`，模型换个目录再写就再也收不到提醒）
      const fresh = bad.filter((b) => !st.nudgedPaths.has(b.path))
      if (!fresh.length) return skip('dedupe-layout')
      if (typeof agent.steer !== 'function') return skip('no-steer')

      const first = fresh[0]
      const more = fresh.length > 1 ? `（本回合还有 ${fresh.length - 1} 处同类）` : ''
      const suggest = suggestDirs(cwd, rules)
      const hint = suggest.length
        ? `可移到 ${suggest.map((d) => `${d}/`).join('、')}，或把顶层 .md/.png 等文件放进 DSH-Go/（子目录需登记 dshGoDirExceptions）；`
        : `可移到本工作区允许的目录（见 ${RULES_REL}），或把顶层 .md/.png 等文件放进 DSH-Go/；`
      const body = `[布局提示] 本回合把 ${first.path} 写在${first.where}，不在允许清单里${more}。${hint}确认要原位就回「无需处理」。`

      for (const b of fresh) st.nudgedPaths.add(b.path)
      if (st.nudgedPaths.size > 200) st.nudgedPaths.clear()   // 长会话防膨胀
      st.lastNudgeTurn = t
      st.lastFired = { turn: t, paths: fresh.map((b) => b.path) }
      agent.steer(userMessage(body))
      logFor(cwd, `fired where=${first.where} path=${first.path} count=${bad.length} ${tag}`)
    } catch (e) {
      logFor(cwd, `error ${tag} ${snippet(e?.stack || e?.message || e, 300)}`)
    }
  }))

  disposers.push(ctx.on('agent/disposed', ({ agent } = {}) => {
    const sid = agent?.session?.id
    if (sid) state.delete(String(sid))
  }))

  return () => {
    state.clear()
    for (const d of disposers) {
      try { d() } catch { /* 忽略 */ }
    }
  }
}

// 供离线测试使用（不参与运行时逻辑）
export const __test = { checkPath, writeTargets, toRel, readRules, normalizeRules, suggestDirs, stateTargets, shellTargets, codeWrites, stripHeredocs, tokenizeShell }
