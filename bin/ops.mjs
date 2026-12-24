#!/usr/bin/env node
// AI account by project: operations CLI. Usage: node bin/ops.mjs <command> [args]   (see README.md)
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_FILE, PROVIDERS, SYSTEM, accountFromPointer, chooseAccount, defaultConfigPath, findAccount, limitStatus, normalizePath, parseConfig, pathFromWorkspaceId, profileHome, providerOfAgent, readAccountList, resolveTargets, sameAccount } from '../src/core.mjs'
import { orcaCli, orcaDataDir } from '../src/paths.mjs'
import { sendToChat } from './send.mjs'

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..')
// The plugin is this folder when the manifest sits at its root, else the `plugin` folder next to bin.
const PLUGIN_DIR = existsSync(join(ROOT, 'orca-plugin.json')) ? ROOT : join(ROOT, 'plugin')
const ORCA_DATA = orcaDataDir()
const CONFIG = process.env.ORCA_PROFILE_SWITCH_CONFIG || defaultConfigPath(ORCA_DATA)
const ORCA = orcaCli()
// Backups never go inside the plugin folder: Orca hashes every file there.
const BACKUPS = process.env.ORCA_PROFILE_SWITCH_BACKUPS || (PLUGIN_DIR === ROOT ? join(dirname(CONFIG), 'ai-account-by-project-backups') : join(ROOT, 'backups'))
const POINTER = join(ORCA_DATA, 'claude-profiles', 'selected-host')
const READINGS = process.env.ORCA_PROFILE_SWITCH_READINGS || join(ORCA_DATA, 'orca-usage-readings.json')
const STATE_DB = join(ORCA_DATA, 'profiles', 'local-default', 'profile-state.db')
const SESSION_DB = join(ORCA_DATA, 'agent-session-domain.db')
const SEND_LOCK = join(dirname(CONFIG), 'ai-account-by-project-send.lock')
const SEND_LOCK_STALE_MS = 5 * 60_000 // longer than any one send
const PLUGIN_IDS = ['ai-account-by-project', 'claude-account-by-project'] // current, then v0.1

const EMPTY = { enabled: true, followFocus: true, launchHook: true, default: {}, rules: [] }
/** The raw mapping file; a file that does not exist yet reads as an empty mapping. */
const rawConfig = () => (existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : structuredClone(EMPTY))
const config = () => parseConfig(JSON.stringify(rawConfig()))

function orcaJson(args) {
  const out = execFileSync(ORCA, [...args, '--json'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 << 20 })
  return JSON.parse(out).result
}

function orcaRun(args) {
  const r = spawnSync(ORCA, [...args, '--json'], { encoding: 'utf8', windowsHide: true })
  let json = null
  try {
    json = JSON.parse(r.stdout)
  } catch {}
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr }
}

const listCache = new Map()
function accounts(provider) {
  if (!listCache.has(provider)) listCache.set(provider, readAccountList(provider, orcaJson(['account', 'list', '--agent', provider])))
  return listCache.get(provider)
}

function label(provider, id) {
  if (id === null || id === undefined) return '(none)'
  if (sameAccount(id, SYSTEM)) return provider === 'claude' ? `System default (${orcaJson(['account', 'list', '--agent', 'claude']).systemDefaultHome})` : 'System default'
  const a = accounts(provider).accounts.find((x) => sameAccount(x.id, id))
  return a ? `${a.label ?? a.email} [${id}]` : `UNKNOWN ACCOUNT ${id}`
}

let readingsCache
function readings() {
  if (readingsCache === undefined) {
    try {
      readingsCache = JSON.parse(readFileSync(READINGS, 'utf8'))
    } catch {
      readingsCache = null
    }
  }
  return readingsCache
}

function usage(cfg, p, id, now) {
  const r = readings()
  return r ? limitStatus(r, p, id, now, cfg.limits) : { state: 'unknown' }
}

function showUsage(st) {
  if (!st || st.state === 'unknown') return 'no usage reading'
  const when = (ms) => new Date(ms).toISOString().replace(/:\d\d\.\d+Z$/, 'Z')
  return `${st.state} (${st.window} ${st.pct}%${st.resetsAt ? `, ${st.resetsAt <= Date.now() ? 'reset' : 'resets'} ${when(st.resetsAt)}` : ''}, read ${when(st.at)})`
}

/** Same choice the plugin makes: primary unless limited, spare while limited, primary after the reset. */
function decision(cfg, p, a) {
  if (!a.spare) return { account: a.account, choice: 'primary', reason: 'no spare' }
  const now = Date.now()
  return chooseAccount({ primary: a.account, spare: a.spare, current: accounts(p).active, primaryStatus: usage(cfg, p, a.account, now), spareStatus: usage(cfg, p, a.spare, now), now })
}

function pointerAccount() {
  try {
    return accountFromPointer(readFileSync(POINTER, 'utf8'))
  } catch {
    return null
  }
}

function installedPlugins() {
  const r = orcaJson(['plugin', 'list'])
  return (r.plugins ?? []).filter((p) => PLUGIN_IDS.some((id) => p.pluginKey === id || p.pluginKey.endsWith(`.${id}`)))
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
}

function parseFlags(args) {
  const flags = { _: [], env: [] }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) flags._.push(a)
    else if (['--dry-run', '--orca-add', '--keep-account', '--folder', '--git', '--json'].includes(a)) flags[a.slice(2)] = true
    else if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${a} needs a value`)
    else if (a === '--env') flags.env.push(args[++i])
    else flags[a.slice(2)] = args[++i]
  }
  return flags
}

function describeTargets(t, indent = '    ') {
  const lines = []
  for (const p of PROVIDERS) {
    const a = t.accounts[p]
    lines.push(`${indent}${p.padEnd(11)} ${a ? `${label(p, a.account)}  [${a.via}${a.matched ? ' ' + a.matched : ''}]` : '(not set: Orca selection left alone)'}`)
    if (a?.spare) lines.push(`${indent}${''.padEnd(11)} spare: ${label(p, a.spare)}`)
  }
  for (const [agent, e] of Object.entries(t.env)) lines.push(`${indent}env ${agent}: ${Object.entries(e.vars).map(([k, v]) => `${k}=${v}`).join(' ')}  [${e.via}]`)
  return lines.join('\n')
}

function cmdResolve(path) {
  if (!path) throw new Error('usage: resolve <path>')
  const t = resolveTargets(config(), { workspacePath: path })
  console.log(`${path} -> ${t.label} [${t.via}${t.matched ? ' ' + t.matched : ''}]\n${describeTargets(t)}`)
  const c = t.accounts.claude
  if (c && !sameAccount(c.account, SYSTEM)) console.log(`    terminal Claude launches get CLAUDE_CONFIG_DIR=${profileHome(ORCA_DATA, c.account)}`)
}

function cmdDryRun() {
  const cfg = config()
  console.log(`Config: ${CONFIG}${cfg.enabled ? '' : '  (DISABLED)'}`)
  const used = new Set([...Object.keys(cfg.default.accounts), ...cfg.rules.flatMap((r) => Object.keys(r.accounts))])
  for (const p of used) console.log(`Selected ${p} account now: ${label(p, accounts(p).active)}${p === 'claude' ? `   (pointer file: ${pointerAccount() ?? 'missing'})` : ''}`)
  for (const rule of [...cfg.rules, { path: '(anything else)', ...cfg.default }]) {
    for (const [p, id] of Object.entries(rule.accounts)) {
      const ok = sameAccount(id, SYSTEM) || accounts(p).accounts.some((a) => sameAccount(a.id, id))
      console.log(`Rule ${rule.path} -> ${rule.label}: ${p} ${label(p, id)} ${ok ? 'OK' : 'PROBLEM: no such account'}`)
    }
    for (const [p, id] of Object.entries(rule.spares ?? {})) {
      const ok = sameAccount(id, SYSTEM) || accounts(p).accounts.some((a) => sameAccount(a.id, id))
      console.log(`Rule ${rule.path} -> ${rule.label}: ${p} spare ${label(p, id)} ${ok ? 'OK' : 'PROBLEM: no such account'}`)
    }
  }
  const repos = new Map(orcaJson(['repo', 'list']).repos.map((r) => [r.id, r.path]))
  const list = orcaJson(['worktree', 'list'])
  const rows = list.worktrees ?? list
  const groups = new Map()
  for (const w of rows) {
    const key = `${w.path}|${repos.get(w.repoId) ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), w])
  }
  console.log(`\n${rows.length} Orca workspaces (grouped by folder):`)
  for (const [key, ws] of groups) {
    const [path, projectPath] = key.split('|')
    const t = resolveTargets(cfg, { workspacePath: path, projectPath })
    const chosen = Object.entries(t.accounts).map(([p, a]) => [p, decision(cfg, p, a)])
    const focus = chosen
      .filter(([p, d]) => !sameAccount(d.account, accounts(p).active))
      .map(([p, d]) => `orca account select --agent ${p} --account ${d.account}`)
    console.log(`- ${path}  (${ws.length} workspace${ws.length > 1 ? 's' : ''}) -> ${t.label} [${t.via}]`)
    console.log(describeTargets(t, '    '))
    for (const [p, d] of chosen.filter(([p]) => t.accounts[p].spare)) console.log(`    ${p} choice: ${d.choice} (${d.reason})`)
    console.log(`    on focus: ${focus.length ? 'would run ' + focus.join('; ') : 'no change'}`)
  }
}

function cmdStatus() {
  for (const p of PROVIDERS) {
    let line
    try {
      const l = accounts(p)
      line = `${label(p, l.active)} (${l.accounts.length} managed account${l.accounts.length === 1 ? '' : 's'})`
    } catch (e) {
      line = `unavailable: ${e.message.split('\n')[0]}`
    }
    console.log(`${p.padEnd(11)} ${line}`)
  }
  console.log(`Claude pointer ${POINTER}: ${pointerAccount() ?? 'missing'}`)
  const cfg = config()
  console.log(`Usage signal: ${READINGS} ${readings() ? 'readable' : 'MISSING (spares then keep whatever is selected)'}; limited at ${cfg.limits.limitPercent}%, stay on the spare from ${cfg.limits.keepSparePercent}%, windows ${cfg.limits.windows.join('+')}`)
  const now = Date.now()
  for (const r of [...cfg.rules, { path: '(anything else)', ...cfg.default }]) {
    console.log(`Rule ${r.path} -> ${r.label}`)
    for (const [p, id] of Object.entries(r.accounts)) {
      const spare = r.spares?.[p]
      console.log(`    ${p} primary: ${label(p, id)}  ${showUsage(usage(cfg, p, id, now))}`)
      if (!spare) {
        console.log(`    ${p} spare:   (none) -> always the primary`)
        continue
      }
      console.log(`    ${p} spare:   ${label(p, spare)}  ${showUsage(usage(cfg, p, spare, now))}`)
      const d = decision(cfg, p, { account: id, spare })
      console.log(`    ${p} chosen:  ${d.choice} ${label(p, d.account)} (${d.reason})`)
    }
  }
  const ps = installedPlugins()
  console.log(`Plugin: ${ps.length ? ps.map((p) => `${p.pluginKey} ${p.version} status=${p.status}`).join(', ') : 'not installed'}`)
  console.log(`Config: ${CONFIG}`)
}

function cmdSync(args) {
  const f = parseFlags(args)
  const path = f._[0] ?? process.cwd()
  const cfg = config()
  const t = resolveTargets(cfg, { workspacePath: path })
  for (const [p, a] of Object.entries(t.accounts)) {
    const active = accounts(p).active
    const d = decision(cfg, p, a)
    console.log(`${path} -> ${p}: primary ${label(p, a.account)}, spare ${a.spare ? label(p, a.spare) : '(none)'}; chosen ${d.choice} (${d.reason})`)
    if (sameAccount(d.account, active)) {
      console.log(`${path} -> ${p}: ${label(p, d.account)} already selected`)
      continue
    }
    const argv = ['account', 'select', '--agent', p, '--account', d.account]
    if (f['dry-run']) {
      console.log(`[dry run] would run: orca ${argv.join(' ')}`)
      continue
    }
    orcaJson(argv)
    console.log(`${path} -> ${p}: selected ${label(p, d.account)} (was ${label(p, active)})`)
  }
  if (Object.keys(t.accounts).length === 0) console.log(`${path}: no provider accounts set, nothing to select`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** One `ops send` at a time: two at once would put each other's account back too early. */
async function sendLock() {
  const until = Date.now() + 120_000
  for (;;) {
    try {
      writeFileSync(SEND_LOCK, String(process.pid), { flag: 'wx' })
      return () => {
        try {
          unlinkSync(SEND_LOCK)
        } catch {}
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let age = 0
      try {
        age = Date.now() - statSync(SEND_LOCK).mtimeMs
      } catch {
        continue // just released
      }
      if (age > SEND_LOCK_STALE_MS) {
        try {
          unlinkSync(SEND_LOCK)
        } catch {}
        continue
      }
      if (Date.now() >= until) throw new Error(`another ops send is running (${SEND_LOCK}); nothing was sent`)
      await sleep(500)
    }
  }
}

/**
 * Which account took a message. Orca numbers every start of a chat's agent (its fence), and keeps
 * that number on both the message and the start, which names the account. Reads only those
 * columns, read-only. undefined: not taken yet, or Orca's tables have changed.
 */
async function launchedAccount(sessionId, messageId) {
  if (!messageId) return undefined
  let db
  try {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(SESSION_DB, { readOnly: true })
    const msg = db.prepare('select dispatch_state state, dispatch_fence fence from journal_submission_attempts where session_id = ? and message_id = ? and current = 1').get(sessionId, messageId)
    if (!msg || msg.state !== 'accepted' || msg.fence === null) return undefined
    const start = db
      .prepare("select json_extract(record_json, '$.launchedAccount.fence') fence, json_extract(record_json, '$.launchedAccount.route') route, json_extract(record_json, '$.launchedAccount.accountId') account from agent_session_records where session_id = ?")
      .get(sessionId)
    if (!start || start.fence !== msg.fence) return undefined
    return { account: start.account ?? (start.route === 'system' ? SYSTEM : null) }
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

/** send <chat id> <message | -> [--wait <seconds>] [--json] [--dry-run]   ("-" reads the message from stdin) */
async function cmdSend(args) {
  // The message is free text: take it before the flags are read, so it may start with "--".
  const [rawId, message, ...more] = args
  if (!rawId || message === undefined) throw new Error('usage: send <chat id> <message | -> [--wait <seconds>] [--json] [--dry-run]')
  const f = parseFlags(more)
  if (f._.length) throw new Error('put the message in quotes, or pass "-" and give it on stdin')
  const wait = f.wait === undefined ? 60 : Number(f.wait)
  if (!Number.isFinite(wait) || wait < 0) throw new Error('--wait needs a number of seconds')
  const id = rawId.replace(/^orca_session_id:/i, '')
  const text = message === '-' ? readFileSync(0, 'utf8') : message
  const cfg = config()
  const workspaces = () => orcaJson(['worktree', 'ps']).worktrees ?? []
  let repos
  const projectPath = (repoId) => (repos ??= new Map(orcaJson(['repo', 'list']).repos.map((r) => [r.id, r.path]))).get(repoId) ?? null
  const place = (w) => ({ id: w.worktreeId, path: w.path, projectPath: projectPath(w.repoId) })
  const selected = (p) => {
    // Claude's selection is one small file: far quicker than asking the CLI, so the switch is shorter.
    const quick = p === 'claude' ? pointerAccount() : null
    if (quick) return quick
    listCache.delete(p)
    return accounts(p).active
  }
  const res = await sendToChat(
    {
      chat: (sid) => {
        const at = orcaJson(['agent', 'show', sid]).places?.[0]
        if (!at) return null
        const c = { kind: at.kind, agent: at.agent, provider: providerOfAgent(at.agent), state: at.state, title: at.title, id: at.worktreeId }
        c.path = pathFromWorkspaceId(at.worktreeId)
        if (!c.path) Object.assign(c, { path: workspaces().find((w) => w.worktreeId === at.worktreeId)?.path ?? null })
        c.projectPath = projectPath(String(at.worktreeId).split('::')[0])
        if (!c.path && !c.projectPath) throw new Error(`cannot tell which folder the chat ${sid} works in; nothing was sent`)
        return c
      },
      focus: () => {
        const w = workspaces().find((x) => x.isActive)
        return w ? place(w) : null
      },
      choose: (p, at) => {
        const a = resolveTargets(cfg, { workspacePath: at.path, projectPath: at.projectPath }).accounts[p]
        if (!cfg.enabled || !a) return null
        readingsCache = undefined
        return decision(cfg, p, a).account
      },
      selected,
      select: (p, account) => {
        orcaJson(['account', 'select', '--agent', p, '--account', account])
        listCache.delete(p)
      },
      deliver: (sid, body) => orcaJson(['agent', 'send', sid, body]).receipt?.chat?.operationId ?? null,
      launched: launchedAccount,
      lock: sendLock,
      sleep,
      now: () => Date.now(),
      log: (m) => console.error(m)
    },
    { id, text, waitMs: wait * 1000, dryRun: f['dry-run'] === true }
  )
  const name = (a) => label(res.provider, a)
  if (f.json) console.log(JSON.stringify(res))
  else if (f['dry-run']) {
    console.log(`Chat "${res.title}" uses ${res.wanted ? name(res.wanted) : 'whatever is selected (nothing is mapped)'}; selected now: ${res.provider ? name(res.selected) : '(no account provider)'}${res.busy ? '; the chat is busy, so send would wait for it' : ''}`)
    console.log('[dry run] nothing was sent')
  } else if (!res.sent) console.log(`Not sent: the chat "${res.title}" was still busy after ${wait} s`)
  else if (!res.wanted) console.log(`Sent to "${res.title}" (${res.reason})`)
  else console.log(`Sent to "${res.title}"${res.ok ? ` on ${name(res.ran)}` : ''}${res.restored ? `; ${res.provider} is back on ${name(res.restored)}` : ''}`)
  if (res.sent && !res.ok) console.error(res.ran ? `warning: it ran on ${name(res.ran)}, not ${name(res.wanted)}: the account changed during the send` : `warning: Orca did not confirm in time which account it runs on (wanted ${name(res.wanted)})`)
  if (!res.sent && !f['dry-run']) process.exitCode = 2
}

function writeConfig(raw, why) {
  parseConfig(JSON.stringify(raw)) // never write a file the plugin would refuse
  mkdirSync(BACKUPS, { recursive: true })
  const bak = join(BACKUPS, `${CONFIG_FILE}.bak-${stamp()}`)
  const had = existsSync(CONFIG)
  if (had) copyFileSync(CONFIG, bak)
  writeFileSync(CONFIG, JSON.stringify(raw, null, 2) + '\n')
  console.log(`${why} in ${CONFIG}${had ? `; previous file saved as ${bak}` : ' (new file)'}`)
}

/** add <path> [--label L] [--claude A] [--codex A] [--opencode A] [--devin A] [--antigravity A] [--<provider>-spare A|none]
 *  [--gemini-home DIR] [--env agent:KEY=VALUE]... [--orca-add [--git]] [--dry-run]
 *  Every provider is optional: a project that names none inherits the defaults. */
function cmdAdd(args) {
  const f = parseFlags(args)
  const path = f._[0]
  if (!path) throw new Error('usage: add <path> [--label L] [--claude <id|email|label|system>] [--codex …] [--opencode …] [--devin …] [--antigravity …] [--<provider>-spare <account|none>] [--gemini-home <dir>] [--env <agent>:<KEY>=<VALUE>] [--orca-add [--git]] [--dry-run]')
  const abs = resolvePath(path)
  const raw = rawConfig()
  raw.rules = Array.isArray(raw.rules) ? raw.rules : []
  let rule = raw.rules.find((r) => normalizePath(r.path) === normalizePath(abs))
  const isNew = !rule
  if (!rule) raw.rules.push((rule = { path: abs, label: f.label ?? abs.split(/[\\/]/).pop() }))
  if (f.label) rule.label = f.label
  if (typeof rule.account === 'string') rule.accounts = { claude: rule.account, ...(rule.accounts ?? {}) }
  delete rule.account
  for (const p of PROVIDERS) {
    if (f[p] === undefined) continue
    if (f[p] === 'inherit') {
      if (rule.accounts) delete rule.accounts[p]
      if (rule.spares) delete rule.spares[p]
      continue
    }
    rule.accounts = { ...(rule.accounts ?? {}), [p]: findAccount(accounts(p), p, f[p]) }
  }
  for (const p of PROVIDERS) {
    const v = f[`${p}-spare`]
    if (v === undefined) continue
    if (v === 'none' || v === 'inherit') {
      if (rule.spares) delete rule.spares[p]
    } else rule.spares = { ...(rule.spares ?? {}), [p]: findAccount(accounts(p), p, v) }
  }
  for (const p of Object.keys(rule.spares ?? {})) if (!rule.accounts?.[p]) delete rule.spares[p] // a spare goes with its primary
  if (rule.spares && Object.keys(rule.spares).length === 0) delete rule.spares
  const envAdds = [...f.env]
  if (f['gemini-home']) envAdds.push(`gemini:GEMINI_CLI_HOME=${resolvePath(f['gemini-home'])}`)
  for (const e of envAdds) {
    const m = /^([^:]+):([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(e ?? '')
    if (!m) throw new Error(`--env must look like <agent>:<KEY>=<VALUE>, got ${e}`)
    rule.env = { ...(rule.env ?? {}) }
    rule.env[m[1].toLowerCase()] = { ...(rule.env[m[1].toLowerCase()] ?? {}), [m[2]]: m[3] }
  }
  if (rule.accounts && Object.keys(rule.accounts).length === 0) delete rule.accounts
  const preview = resolveTargets(parseConfig(JSON.stringify(raw)), { workspacePath: abs })
  console.log(`${isNew ? 'New' : 'Updated'} rule for ${abs}:\n${JSON.stringify(rule, null, 2)}\nResolves to:\n${describeTargets(preview)}`)
  if (f['dry-run']) return console.log(`[dry run] ${CONFIG} not changed`)
  writeConfig(raw, `${isNew ? 'Added' : 'Updated'} ${abs}`)
  if (f['orca-add']) {
    const known = orcaJson(['repo', 'list']).repos.some((r) => normalizePath(r.path) === normalizePath(abs))
    if (known) console.log('Already an Orca project')
    else {
      orcaJson(['repo', 'add', '--path', abs, '--kind', f.git ? 'git' : 'folder'])
      console.log(`Added ${abs} to Orca as a ${f.git ? 'git' : 'folder'} project`)
    }
  }
}

function cmdRemove(args) {
  const f = parseFlags(args)
  const abs = resolvePath(f._[0] ?? '')
  const raw = rawConfig()
  const before = (raw.rules ?? []).length
  raw.rules = (raw.rules ?? []).filter((r) => normalizePath(r.path) !== normalizePath(abs))
  if (raw.rules.length === before) return console.log(`No rule for ${abs}`)
  if (f['dry-run']) return console.log(`[dry run] would remove the rule for ${abs}`)
  writeConfig(raw, `Removed ${abs}`)
}

function cmdList() {
  const cfg = config()
  for (const r of [...cfg.rules, { path: '(default)', ...cfg.default }]) {
    const acc = Object.entries(r.accounts).map(([p, id]) => `${p}=${id}${r.spares?.[p] ? ` (spare ${r.spares[p]})` : ''}`).join(' ') || '(no accounts)'
    const env = Object.entries(r.env).map(([a, v]) => `${a}:${Object.keys(v).join(',')}`).join(' ')
    console.log(`${r.path}  "${r.label}"  ${acc}${env ? '  env ' + env : ''}`)
  }
}

async function backupStateDb(ts) {
  const { DatabaseSync, backup } = await import('node:sqlite')
  const src = new DatabaseSync(STATE_DB, { readOnly: true })
  const dest = join(BACKUPS, `profile-state.db.bak-${ts}`)
  try {
    await backup(src, dest)
  } finally {
    src.close()
  }
  return dest
}

async function cmdInstall(args) {
  const f = parseFlags(args)
  config() // refuse to install with a broken config
  // Back up first: Orca installs an upgrade whose grants did not change without asking.
  mkdirSync(BACKUPS, { recursive: true })
  const ts = stamp()
  const selected = {}
  for (const p of PROVIDERS) {
    try {
      selected[p] = accounts(p).active
    } catch {}
  }
  let dbBackup = null
  try {
    dbBackup = await backupStateDb(ts)
  } catch (e) {
    console.log(`Orca settings DB not backed up (${e.message.split('\n')[0]}); the saved selections below are what uninstall restores`)
  }
  const state = { at: new Date().toISOString(), selectedAccounts: selected, selectedAccount: selected.claude, dbBackup, pluginDir: PLUGIN_DIR }
  const statePath = join(BACKUPS, `state-${ts}.json`)
  writeFileSync(statePath, JSON.stringify(state, null, 2))
  console.log(`${dbBackup ? `Backed up Orca settings DB to ${dbBackup}\n` : ''}Saved current selections to ${statePath}`)
  if (!f.approve) {
    const r = orcaRun(['plugin', 'install', PLUGIN_DIR])
    if (r.code === 0) {
      state.pluginKey = installedPlugins().find((p) => p.pluginKey.endsWith('.ai-account-by-project'))?.pluginKey ?? null
      writeFileSync(statePath, JSON.stringify(state, null, 2))
      return console.log(`Orca upgraded ${state.pluginKey} without a new approval (same grants). Check with: node bin/ops.mjs status`)
    }
    console.log(r.stdout || r.stderr)
    console.log('Nothing installed yet. Re-run with: node bin/ops.mjs install --approve <fingerprint from above>')
    return
  }
  for (const old of installedPlugins().filter((p) => !p.pluginKey.endsWith('.ai-account-by-project'))) {
    const r = orcaRun(['plugin', 'uninstall', old.pluginKey])
    console.log(r.code === 0 ? `Removed the older ${old.pluginKey}` : `Could not remove ${old.pluginKey}: ${r.stdout || r.stderr}`)
  }
  const r = orcaRun(['plugin', 'install', PLUGIN_DIR, '--approve', f.approve])
  if (r.code !== 0) throw new Error(`orca plugin install failed (${r.code}): ${r.stdout || r.stderr}`)
  state.pluginKey = installedPlugins().find((p) => p.pluginKey.endsWith('.ai-account-by-project'))?.pluginKey ?? null
  writeFileSync(statePath, JSON.stringify(state, null, 2))
  console.log(`Installed ${state.pluginKey}. Check with: node bin/ops.mjs status ; orca plugin logs ${state.pluginKey}`)
}

function oldestStateSinceLastUninstall() {
  if (!existsSync(BACKUPS)) return null
  const f = readdirSync(BACKUPS).filter((n) => /^state-.*\.json$/.test(n)).sort()
  if (!f.length) return null
  // The first install's state holds the selections from before the tool ever switched anything.
  return { path: join(BACKUPS, f[0]), ...JSON.parse(readFileSync(join(BACKUPS, f[0]), 'utf8')) }
}

function cmdUninstall(args) {
  const f = parseFlags(args)
  const ps = installedPlugins()
  for (const p of ps) {
    const r = orcaRun(['plugin', 'uninstall', p.pluginKey])
    if (r.code !== 0) throw new Error(`orca plugin uninstall failed: ${r.stdout || r.stderr}`)
    console.log(`Uninstalled ${p.pluginKey}`)
  }
  if (!ps.length) console.log('Plugin not installed')
  const st = oldestStateSinceLastUninstall()
  if (!st) return console.log('No saved state; account selections left as they are')
  const saved = st.selectedAccounts ?? { claude: st.selectedAccount }
  if (f['keep-account']) return console.log(`Account selections left as they are (saved: ${JSON.stringify(saved)})`)
  for (const [p, id] of Object.entries(saved)) {
    if (id === null || id === undefined) continue
    if (sameAccount(accounts(p).active, id)) console.log(`${p}: already ${label(p, id)}`)
    else {
      orcaJson(['account', 'select', '--agent', p, '--account', id])
      console.log(`${p}: restored ${label(p, id)} (from ${st.path})`)
    }
  }
  if (st.dbBackup) console.log(`Orca settings DB backup kept at ${st.dbBackup}. Restore it only by hand with Orca closed; it would also roll back every other Orca setting changed since.`)
}

const [cmd, ...rest] = process.argv.slice(2)
const commands = {
  'dry-run': () => cmdDryRun(),
  resolve: () => cmdResolve(rest[0]),
  status: () => cmdStatus(),
  sync: () => cmdSync(rest),
  send: () => cmdSend(rest),
  add: () => cmdAdd(rest),
  remove: () => cmdRemove(rest),
  list: () => cmdList(),
  install: () => cmdInstall(rest),
  uninstall: () => cmdUninstall(rest)
}
if (!commands[cmd]) {
  console.log(`usage: node bin/ops.mjs <command>
  list | resolve <path> | dry-run | status
  add <path> [--label L] [--claude A] [--codex A] [--opencode A] [--devin A] [--antigravity A]
             [--gemini-home DIR] [--env agent:KEY=VALUE] [--orca-add [--git]] [--dry-run]
             [--claude-spare A|none] (likewise --codex-spare …: used while the primary is at its usage limit)
             (A = account id, email, label or "system"; "inherit" removes it; every provider is optional)
  remove <path> [--dry-run]
  sync [path] [--dry-run]
  send <chat id> <message | -> [--wait <seconds>] [--json] [--dry-run]
             (sends to a chat on its own project's account, then puts the selection back; exit 2 = busy, not sent)
  install [--approve <fingerprint>] | uninstall [--keep-account]`)
  process.exit(cmd ? 1 : 0)
}
try {
  await commands[cmd]()
} catch (e) {
  console.error(`error: ${e.message}`)
  process.exit(1)
}
