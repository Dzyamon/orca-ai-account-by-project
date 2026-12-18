// Orca plugin entry: wires the switcher to Orca's events, hooks, panel, status bar and the `orca` CLI.
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONFIG_FILE, PROVIDERS, defaultConfigPath, parseConfig, pickPluginKey, readAccountList, sameAccount } from './core.mjs'
import { EMPTY_MAPPING, PROVIDER_NAMES, accountLabel, buildPanelState, focusRows, lacksSentence, plainReason, selectedRows, spareLacks, setEnabled, setEntry, setLimits, statusLine } from './mapping.mjs'
import { orcaCli as findOrcaCli, orcaDataDir as findOrcaDataDir } from './paths.mjs'
import { createSwitcher } from './switcher.mjs'

const STATUS_ITEM = 'account'
const PANEL = 'accounts'
const UI_BACKUPS_KEPT = 20
const HISTORY_FILE = 'ai-account-by-project-history.json'
const HISTORY_KEPT = 10
const POINTER_POLL_MS = 60_000 // backs up the watch on Claude's selected-account file

let switcher = null
let disposables = []

function runOrca(cli, args) {
  return new Promise((resolve, reject) => {
    execFile(cli, [...args, '--json'], { timeout: 15000, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) {
        // A refused command still prints JSON: keep its code (such as no_workspace) and its own words.
        let refused = null
        try {
          refused = JSON.parse(stdout).error
        } catch {
          // not JSON: the process itself failed
        }
        if (refused?.message) return reject(Object.assign(new Error(refused.message), { code: refused.code }))
        return reject(new Error(`${err.message} ${String(stderr || stdout).slice(0, 300)}`))
      }
      try {
        resolve(JSON.parse(stdout).result)
      } catch (e) {
        reject(e)
      }
    })
  })
}

/** An error the panel receives with its code (see Orca's host error codes). */
function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

function pluginManifest() {
  try {
    const m = JSON.parse(readFileSync(join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8'))
    return { id: m.id ?? null, version: m.version ?? null }
  } catch {
    return { id: null, version: null }
  }
}

/**
 * Shows this plugin's panel in Orca's right sidebar. The plugin API has no call for that, so this
 * goes through `orca plugin open`, the same way the worker switches accounts. `run(args)` runs the
 * Orca CLI; `me` is `{ id, version, dir, key }` and keeps the key once it is known.
 * Returns the line Orca shows the user.
 */
export async function openOwnPanel(run, me) {
  try {
    if (!me.key) me.key = pickPluginKey((await run(['plugin', 'list']))?.plugins, me.id, { dir: me.dir, version: me.version, panel: PANEL })
    if (!me.key) return 'Orca does not list this plugin, so the panel could not be opened. Open "AI account" in the right sidebar.'
    await run(['plugin', 'open', me.key, '--panel', PANEL])
    return 'The "AI account" panel is open in the right sidebar.'
  } catch (e) {
    me.key = null // asked again next time: the plugin may have been reinstalled under another key
    if (e?.code === 'no_workspace') return 'Open a project in Orca first: the panel sits in the right sidebar of a project.'
    return `The panel could not be opened: ${String(e?.message ?? e).slice(0, 200)}`
  }
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

export default function activate(orca) {
  const env = process.env
  const dryRun = env.ORCA_PROFILE_SWITCH_DRY_RUN === '1'
  const orcaDataDir = findOrcaDataDir(env)
  const configPath = env.ORCA_PROFILE_SWITCH_CONFIG || defaultConfigPath(orcaDataDir)
  const orcaCli = findOrcaCli(env)
  const pointer = env.ORCA_CLAUDE_PROFILE_POINTER || join(orcaDataDir, 'claude-profiles', 'selected-host')
  const readingsFile = join(orcaDataDir, 'orca-usage-readings.json')
  const historyPath = join(dirname(configPath), HISTORY_FILE)
  const { id: pluginId, version } = pluginManifest()
  const me = { id: pluginId, version, dir: PLUGIN_DIR, key: null }
  const lastChoice = new Map() // `<provider>|<primary>` -> 'primary' | 'spare'
  const said = new Set()
  let lastConfigError = null

  const logOnce = (msg) => {
    if (said.has(msg)) return
    said.add(msg)
    orca.log(msg)
  }

  /** The mapping file as it is: { hasFile, raw, cfg, error }. `cfg` is null when it cannot be used. */
  function readMapping() {
    let text
    try {
      text = readFileSync(configPath, 'utf8')
    } catch (e) {
      if (e?.code === 'ENOENT') return { hasFile: false, raw: null, cfg: null, error: null }
      return { hasFile: true, raw: null, cfg: null, error: String(e?.message ?? e) }
    }
    try {
      return { hasFile: true, raw: JSON.parse(text), cfg: parseConfig(text), error: null }
    } catch (e) {
      return { hasFile: true, raw: null, cfg: null, error: String(e?.message ?? e) }
    }
  }

  /** Keeps the old file beside the mapping, then replaces the mapping in one step. */
  function writeMapping(next) {
    const dir = dirname(configPath)
    mkdirSync(dir, { recursive: true })
    if (existsSync(configPath)) {
      const backups = join(dir, 'ai-account-by-project-backups')
      const prefix = `${CONFIG_FILE}.ui-bak-`
      try {
        mkdirSync(backups, { recursive: true })
        copyFileSync(configPath, join(backups, `${prefix}${stamp()}`))
        const old = readdirSync(backups).filter((n) => n.startsWith(prefix)).sort()
        for (const name of old.slice(0, Math.max(0, old.length - UI_BACKUPS_KEPT))) unlinkSync(join(backups, name))
      } catch (e) {
        throw fail('action_failed', `could not back up the mapping file, nothing changed: ${e?.message ?? e}`)
      }
    }
    const tmp = `${configPath}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
    renameSync(tmp, configPath)
  }

  function editMapping(change) {
    const cur = readMapping()
    if (cur.error) throw fail('conflict', `The mapping file has an error. Fix it in ${configPath} first: ${cur.error}`)
    let next
    try {
      next = change(cur.raw ?? EMPTY_MAPPING)
    } catch (e) {
      throw fail('invalid_params', String(e?.message ?? e))
    }
    writeMapping(next)
  }

  async function setting(key, fallback) {
    try {
      const v = await orca.settings?.get(key)
      return v === undefined || v === null ? fallback : v
    } catch {
      return fallback
    }
  }

  /** Orca's own usage readings; only ever read. */
  function readReadings() {
    try {
      return JSON.parse(readFileSync(readingsFile, 'utf8'))
    } catch {
      return null
    }
  }

  /**
   * The history file beside the mapping: `switches`, newest first, and `seen`, the account of each
   * provider as the plugin last saw it, so that a change made in Orca (its account menu, or its
   * own switching at a usage limit) shows up next to the plugin's own switches.
   */
  function readHistoryFile() {
    try {
      const file = JSON.parse(readFileSync(historyPath, 'utf8'))
      const seen = file?.seen && typeof file.seen === 'object' && !Array.isArray(file.seen) ? file.seen : {}
      return { seen: { ...seen }, switches: Array.isArray(file?.switches) ? file.switches : [] }
    } catch {
      return { seen: {}, switches: [] }
    }
  }

  function writeHistoryFile(file) {
    mkdirSync(dirname(historyPath), { recursive: true })
    const tmp = `${historyPath}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, seen: file.seen, switches: file.switches.slice(0, HISTORY_KEPT) }, null, 2) + '\n')
    renameSync(tmp, historyPath)
  }

  const readHistory = () => readHistoryFile().switches

  const outsideEntry = (provider, from, to, at, list) => ({
    at,
    provider,
    from,
    fromLabel: accountLabel(list, from),
    to,
    toLabel: accountLabel(list, to),
    where: null,
    label: null,
    cause: 'outside',
    choice: null,
    reason: null
  })

  // Providers this plugin is switching right now: their change is its own, not one made in Orca.
  const ownSwitches = new Map()

  /** Adds one switch to the history file, one write at a time, and tells the panel. */
  let historyTurn = Promise.resolve()
  function recordSwitch(ev) {
    historyTurn = historyTurn
      .then(async () => {
        const lists = await listsFor([ev.provider])
        const file = readHistoryFile()
        const earlier = []
        if (!dryRun) {
          // A dry run selects nothing, so it leaves what was seen alone.
          const before = file.seen[ev.provider]
          if (before && ev.from && !sameAccount(before, ev.from)) earlier.push(outsideEntry(ev.provider, before, ev.from, ev.at - 1, lists[ev.provider]))
          file.seen[ev.provider] = ev.to
          ownSwitches.delete(ev.provider)
        }
        const entry = {
          at: ev.at,
          provider: ev.provider,
          from: ev.from ?? null,
          fromLabel: ev.from ? accountLabel(lists[ev.provider], ev.from) : null,
          to: ev.to,
          toLabel: accountLabel(lists[ev.provider], ev.to),
          where: ev.where ?? null,
          label: ev.label ?? null,
          cause: ev.cause ?? null,
          choice: ev.choice ?? null,
          reason: ev.reason ?? null,
          ...(dryRun ? { dryRun: true } : {})
        }
        writeHistoryFile({ seen: file.seen, switches: [entry, ...earlier, ...file.switches] })
        changed()
      })
      .catch((e) => logOnce(`switch history not saved: ${e?.message ?? e}`))
    return historyTurn
  }

  /**
   * Compares a provider's account with the one last seen and keeps a change made in Orca. The
   * first look only notes the account. Runs in turn with recordSwitch, so it never takes the
   * plugin's own switch for one made in Orca.
   */
  function noticeOutside(provider) {
    if (dryRun && provider !== 'claude') return historyTurn // a dry run lists no accounts
    historyTurn = historyTurn
      .then(async () => {
        if (ownSwitches.has(provider)) return
        const now = await sw.current(provider).catch(() => null)
        if (typeof now !== 'string' || now === '') return
        const file = readHistoryFile()
        const before = file.seen[provider]
        if (before && sameAccount(before, now)) return
        file.seen[provider] = now
        if (before) {
          const lists = await listsFor([provider])
          file.switches.unshift(outsideEntry(provider, before, now, Date.now(), lists[provider]))
          orca.log(`${provider}: account changed in Orca, from ${before} to ${now}`)
        }
        writeHistoryFile(file)
        if (before) {
          changed()
          void refreshStatus()
        }
      })
      .catch((e) => logOnce(`account change not noted: ${e?.message ?? e}`))
    return historyTurn
  }

  /** Looks at every provider the mapping names (Claude always, its file is cheap to read). */
  function noticeAll() {
    const named = new Set(['claude'])
    const cfg = readMapping().cfg
    for (const rule of [cfg?.default, ...(cfg?.rules ?? [])]) for (const p of Object.keys(rule?.accounts ?? {})) named.add(p)
    for (const p of named) if (PROVIDERS.includes(p)) void noticeOutside(p)
    return historyTurn
  }

  switcher = createSwitcher({
    orcaDataDir,
    userHome: homedir(),
    codexHome: join(homedir(), '.codex'),
    host: orca.host,
    log: (m) => orca.log(m),
    homeExists: (p) => existsSync(p),
    readClaudePointer: () => {
      try {
        return readFileSync(pointer, 'utf8')
      } catch {
        return null
      }
    },
    readReadings,
    readConfig: () => {
      try {
        const cfg = parseConfig(readFileSync(configPath, 'utf8'))
        lastConfigError = null
        return cfg
      } catch (e) {
        const msg = e?.code === 'ENOENT' ? `no mapping file yet, doing nothing: create ${configPath} (see the README)` : `config ${configPath} unusable, doing nothing: ${e?.message ?? e}`
        if (msg !== lastConfigError) orca.log(msg)
        lastConfigError = msg
        return null
      }
    },
    listAccounts: async (provider) =>
      dryRun ? { active: null, accounts: [] } : readAccountList(provider, await runOrca(orcaCli, ['account', 'list', '--agent', provider])),
    selectAccount: async (provider, id) => {
      if (dryRun) return orca.log(`[dry run] would run: orca account select --agent ${provider} --account ${id}`)
      ownSwitches.set(provider, id)
      try {
        await runOrca(orcaCli, ['account', 'select', '--agent', provider, '--account', id])
      } catch (e) {
        ownSwitches.delete(provider)
        throw e
      }
    },
    onSync: (view) => {
      void afterSync(view)
    },
    onSwitch: (ev) => {
      recordSwitch(ev)
    }
  })
  const sw = switcher

  async function listsFor(providers, fresh = false) {
    const lists = {}
    await Promise.all(
      providers.map(async (p) => {
        try {
          lists[p] = await sw.accounts(p, fresh)
        } catch (e) {
          lists[p] = { active: null, accounts: [], error: String(e?.message ?? e).slice(0, 200) }
        }
      })
    )
    return lists
  }

  /** The focused workspace's mapping and choices; null without a focus, a mapping, or a local folder. */
  async function focusView(cfg) {
    if (!cfg) return null
    try {
      const ctx = await orca.host.call('workspace.readContext', {})
      return ctx?.workspaceId ? await sw.inspect(ctx.workspaceId, cfg) : null
    } catch (e) {
      logOnce(`focused workspace not readable: ${e?.message ?? e}`)
      return null
    }
  }

  async function panelState({ fresh = false } = {}) {
    const cur = readMapping()
    const lists = await listsFor(PROVIDERS, fresh)
    const current = {}
    await Promise.all(
      PROVIDERS.map(async (p) => {
        current[p] = await sw.current(p).catch(() => null)
      })
    )
    let projects = []
    try {
      projects = (await orca.host.call('project.list', {}))?.projects ?? []
    } catch (e) {
      logOnce(`project list not readable: ${e?.message ?? e}`)
    }
    return {
      ...buildPanelState({
        version,
        configPath,
        ...cur,
        lists,
        current,
        projects,
        view: await focusView(cur.cfg),
        notifyOnSwitch: await setting('notifyOnSwitch', true),
        statusBar: await setting('statusBar', true),
        readings: readReadings(),
        now: Date.now(),
        history: readHistory()
      }),
      dryRun
    }
  }

  /** Status bar item for the focused workspace. `view` is passed after a sync, else looked up. */
  let statusTurn = 0
  async function refreshStatus(view) {
    // Calls overlap (start-up, a sync, a panel edit): only the newest one may draw.
    const turn = ++statusTurn
    try {
      const cur = readMapping()
      const enabled = cur.cfg ? cur.cfg.enabled : cur.raw?.enabled !== false
      const v = view !== undefined ? view : enabled ? await focusView(cur.cfg) : null
      const providers = (v?.results ?? []).map((r) => r.provider)
      const lists = await listsFor(providers)
      // The item names the account selected in Orca now, also after a change made in Orca itself.
      // A dry run selects nothing, so there it names the account the project would get.
      const current = {}
      if (!dryRun) for (const p of providers) current[p] = await sw.current(p).catch(() => null)
      const line = statusLine({ enabled, error: cur.error, rows: selectedRows(focusRows(v, lists), current, lists), where: v ? (v.workspacePath ?? v.projectPath) : null })
      const visible = (await setting('statusBar', true)) !== false
      if (turn !== statusTurn) return
      await orca.host.call('statusBar.update', { id: STATUS_ITEM, text: line.text, tone: line.tone, tooltip: line.tooltip, visible })
    } catch (e) {
      logOnce(`status bar not updated: ${e?.message ?? e}`)
    }
  }

  function changed() {
    try {
      orca.panels.post('state.changed', {})
    } catch (e) {
      logOnce(`panel not told about a change: ${e?.message ?? e}`)
    }
  }

  /** Tells the person when a usage limit moves a project to its spare account, or back. */
  async function notifyLimitMoves(view) {
    const moves = []
    for (const r of view.results) {
      if (!r.spare || r.failed) continue
      const key = `${r.provider}|${String(r.primary).toLowerCase()}`
      const before = lastChoice.get(key)
      lastChoice.set(key, r.choice)
      if (before === undefined ? r.choice === 'spare' && r.switched : before !== r.choice) moves.push(r)
    }
    if (moves.length === 0 || (await setting('notifyOnSwitch', true)) === false) return
    const lists = await listsFor(moves.map((r) => r.provider))
    for (const r of moves) {
      const name = PROVIDER_NAMES[r.provider] ?? r.provider
      try {
        await orca.host.call('notifications.show', {
          title: r.choice === 'spare' ? `${name}: using the spare account` : `${name}: back on the main account`,
          body: [
            `${accountLabel(lists[r.provider], r.account)} for ${r.label}: ${plainReason(r.reason)}.`,
            r.choice === 'spare' ? lacksSentence(accountLabel(lists[r.provider], r.spare), spareLacks(r)) : ''
          ]
            .filter(Boolean)
            .join(' ')
            .slice(0, 400)
        })
      } catch (e) {
        logOnce(`notification not shown: ${e?.message ?? e}`)
      }
    }
  }

  async function afterSync(view) {
    noticeAll()
    await refreshStatus(view)
    changed()
    await notifyLimitMoves(view).catch((e) => logOnce(`notification failed: ${e?.message ?? e}`))
  }

  /** After the mapping or a setting changed: apply it to the focused workspace and redraw. */
  async function apply(why) {
    const view = await sw.syncToFocus(why).catch((e) => (orca.log(`sync failed: ${e?.message ?? e}`), null))
    // A sync that found a target has already redrawn (afterSync); cover the cases where it found none.
    if (!view) {
      await refreshStatus()
      changed()
    }
    return view
  }

  const str = (v, name) => {
    if (typeof v !== 'string' || v.trim() === '') throw fail('invalid_params', `${name}: text is required`)
    return v.trim()
  }
  const optional = (v, name) => (v === null || v === undefined ? v : str(v, name))

  const handlers = {
    'state.get': async (input) => {
      await noticeAll()
      return panelState({ fresh: input?.fresh === true })
    },
    'mapping.set': async (input) => {
      const path = input?.path === null || input?.path === undefined ? null : str(input.path, 'path')
      editMapping((raw) => setEntry(raw, { path, label: optional(input?.label, 'label') ?? undefined, provider: str(input?.provider, 'provider'), account: optional(input?.account, 'account'), spare: optional(input?.spare, 'spare') }))
      await apply('mapping changed')
      return panelState()
    },
    'limits.set': async (input) => {
      editMapping((raw) => setLimits(raw, { limitPercent: input?.limitPercent, keepSparePercent: input?.keepSparePercent }))
      await apply('limits changed')
      return panelState()
    },
    'enabled.set': async (input) => {
      if (typeof input?.enabled !== 'boolean') throw fail('invalid_params', 'enabled: true or false')
      editMapping((raw) => setEnabled(raw, input.enabled))
      await apply(input.enabled ? 'switched on' : 'switched off')
      return panelState()
    },
    'setting.set': async (input) => {
      const key = str(input?.key, 'key')
      if (!['notifyOnSwitch', 'statusBar'].includes(key) || typeof input?.value !== 'boolean') throw fail('invalid_params', 'setting: notifyOnSwitch or statusBar, true or false')
      await orca.settings.set(key, input.value)
      await refreshStatus()
      return panelState()
    },
    'sync.now': async () => {
      await apply('sync now')
      return panelState({ fresh: true })
    }
  }
  for (const [name, handler] of Object.entries(handlers)) disposables.push(orca.panels.handle(name, handler))

  disposables.push(
    orca.commands.register('sync', async () => {
      const cur = readMapping()
      if (cur.error) return `The mapping file has an error: ${cur.error}`
      if (!cur.hasFile) return `No mapping yet. Open the "AI account" panel, or create ${configPath}.`
      if (!cur.cfg.enabled) return 'Switching accounts by project is off.'
      const view = await apply('sync now')
      if (!view) return 'No local project in focus.'
      if (view.results.length === 0) return `No account is mapped for ${view.workspacePath ?? view.projectPath}.`
      const lists = await listsFor(view.results.map((r) => r.provider))
      return focusRows(view, lists)
        .map((r, i) => `${r.name}: ${r.accountLabel}${r.spare ? ` (${r.reason})` : ''}${view.results[i].switched ? ', switched now' : ''}`)
        .join('\n')
    }),
    orca.commands.register('open', async () => {
      if (!dryRun) return openOwnPanel((args) => runOrca(orcaCli, args), me)
      orca.log(`[dry run] would run: orca plugin open <this plugin> --panel ${PANEL}`)
      return 'Dry run: the panel was not opened.'
    }),
    orca.commands.register('toggle', async () => {
      const cur = readMapping()
      if (cur.error) return `The mapping file has an error: ${cur.error}`
      const on = !(cur.cfg ? cur.cfg.enabled : true)
      editMapping((raw) => setEnabled(raw, on))
      await apply(on ? 'switched on' : 'switched off')
      return on ? 'Switching accounts by project is on.' : 'Switching accounts by project is off.'
    })
  )

  disposables.push(orca.events.on('workspace.changed', (payload) => sw.onWorkspaceChanged(payload)))
  disposables.push(orca.hooks.on('agent.launch.before', (event, next) => sw.onLaunch(event, next)))
  try {
    const off = orca.settings?.onDidChange?.(() => void refreshStatus().then(changed))
    if (off) disposables.push(off)
  } catch (e) {
    logOnce(`settings changes not followed: ${e?.message ?? e}`)
  }
  // Claude's selected account is one small file: follow it, so a change made in Orca's account
  // menu is in the history at once. Other providers are looked at on each sync and panel load.
  let pointerTimer = null
  const pointerChanged = () => {
    clearTimeout(pointerTimer)
    // Redraw the status bar item too, whoever made the change.
    pointerTimer = setTimeout(() => void noticeOutside('claude').then(() => refreshStatus()), 300)
  }
  try {
    const watcher = watch(dirname(pointer), (_event, name) => {
      if (!name || String(name).toLowerCase() === basename(pointer).toLowerCase()) pointerChanged()
    })
    watcher.on('error', (e) => logOnce(`account file not followed: ${e?.message ?? e}`))
    disposables.push({ dispose: () => watcher.close() })
  } catch (e) {
    logOnce(`account file not followed: ${e?.message ?? e}`)
  }
  // Usage: Orca rewrites its readings file while an account is in use. A change that moves the
  // focused project to its spare (or back after a reset) is applied at once; the minute poll
  // covers resets, which happen with no new reading.
  const checkUsage = () =>
    void sw
      .checkLimits()
      .then((view) => (view ? undefined : refreshStatus()))
      .catch((e) => logOnce(`usage check failed: ${e?.message ?? e}`))
  let usageTimer = null
  try {
    const usageWatcher = watch(dirname(readingsFile), (_event, name) => {
      if (name && String(name).toLowerCase() !== basename(readingsFile).toLowerCase()) return
      clearTimeout(usageTimer)
      usageTimer = setTimeout(checkUsage, 1000)
    })
    usageWatcher.on('error', (e) => logOnce(`usage readings not followed: ${e?.message ?? e}`))
    disposables.push({ dispose: () => (usageWatcher.close(), clearTimeout(usageTimer)) })
  } catch (e) {
    logOnce(`usage readings not followed: ${e?.message ?? e}`)
  }
  const poll = setInterval(() => {
    void noticeOutside('claude')
    checkUsage()
  }, POINTER_POLL_MS)
  poll.unref?.()
  disposables.push({ dispose: () => (clearInterval(poll), clearTimeout(pointerTimer)) })
  void noticeOutside('claude')
  checkUsage()

  void refreshStatus()
  orca.log(`ai-account-by-project ${version ?? ''} active (config ${configPath}${dryRun ? ', dry run' : ''})`)
}

export function deactivate() {
  switcher?.dispose()
  switcher = null
  for (const d of disposables) {
    try {
      d?.dispose?.()
    } catch {
      // already gone
    }
  }
  disposables = []
}
