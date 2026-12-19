// The plugin's behaviour, with every side effect passed in so tests can run it without Orca.
import { SYSTEM, accountFromPointer, chooseAccount, limitForecast, limitStatus, modelsWithReadings, pathFromWorkspaceId, profileHome, providerOfAgent, resolveTargets, sameAccount } from './core.mjs'

const HOOK_BUDGET_MS = 1500 // Orca gives a hook 2 s; stay under it
const FOCUS_DEBOUNCE_MS = 300
const RESYNC_AFTER_LAUNCH_MS = 20000
const LIST_CACHE_MS = 60000

/**
 * deps: {
 *   readConfig(): config | null             parsed mapping file, or null when missing/invalid
 *   readClaudePointer(): string | null      claude-profiles/selected-host, null if absent
 *   listAccounts(provider): Promise<list>   normalized `orca account list --agent <provider>`
 *   selectAccount(provider, id): Promise    `orca account select --agent <provider> --account <id>`
 *   homeExists(path): boolean
 *   readReadings(): object | null          Orca's orca-usage-readings.json, null if unreadable
 *   orcaDataDir, userHome: string; codexHome?: string (Codex's own default home)
 *   host: { call(method, params?) }         Orca host API
 *   log(msg), setTimeout, clearTimeout
 *   onSync?(view, why)                      after each sync: what was chosen and what was switched
 *   onSwitch?({ at, provider, from, to, cause, where, label, choice, reason })
 *                                           after each account that was really selected, launches included
 * }
 */
export function createSwitcher(deps) {
  const setT = deps.setTimeout ?? setTimeout
  const clearT = deps.clearTimeout ?? clearTimeout
  const lists = new Map() // provider -> { at, list }
  let chain = Promise.resolve()
  let focusTimer = null
  let resyncTimer = null
  let lastFocusId = null
  const now = () => (deps.now ? deps.now() : Date.now())

  const config = () => {
    const c = deps.readConfig()
    return c && c.enabled ? c : null
  }

  async function accountList(provider, fresh) {
    const hit = lists.get(provider)
    if (!fresh && hit && now() - hit.at < LIST_CACHE_MS) return hit.list
    const list = await deps.listAccounts(provider)
    lists.set(provider, { at: now(), list })
    return list
  }

  async function currentAccount(provider, fresh = true) {
    if (provider === 'claude') {
      const text = deps.readClaudePointer()
      if (text !== null) return accountFromPointer(text)
    }
    return (await accountList(provider, fresh)).active
  }

  async function workspacePaths(workspaceId) {
    let workspacePath = pathFromWorkspaceId(workspaceId)
    let projectId = typeof workspaceId === 'string' && workspaceId.includes('::') ? workspaceId.split('::')[0] : null
    if (!workspacePath) {
      const list = await deps.host.call('workspace.list', {})
      const row = (list?.workspaces ?? []).find((w) => w.id === workspaceId)
      if (row) {
        if (row.hostId && row.hostId !== 'local') return null // SSH / remote runtimes: leave alone
        workspacePath = row.path
        projectId = row.projectId ?? projectId
      }
    }
    let projectPath = null
    if (projectId) {
      try {
        const projects = await deps.host.call('project.list', {})
        projectPath = (projects?.projects ?? []).find((p) => p.id === projectId)?.path ?? null
      } catch {
        projectPath = null
      }
    }
    return workspacePath || projectPath ? { workspacePath, projectPath } : null
  }

  async function targetFor(cfg, workspaceId) {
    if (!workspaceId) return null
    const paths = await workspacePaths(workspaceId)
    if (!paths) return null
    if (/^\\\\wsl(\.localhost|\$)\\/i.test(paths.workspacePath ?? '') || /^\/\/wsl\.localhost\//i.test(paths.workspacePath ?? '')) return null
    return { ...resolveTargets(cfg, paths), ...paths }
  }

  /** Usage of a provider's accounts from Orca's readings, read once per call. */
  function usageReader(cfg, provider) {
    let readings = null
    try {
      readings = deps.readReadings ? deps.readReadings() : null
    } catch {
      readings = null
    }
    const t = now()
    return {
      t,
      status: (id) => (readings ? limitStatus(readings, provider, id, t, cfg.limits) : { state: 'unknown' }),
      forecast: (id) => (readings ? limitForecast(readings, provider, id, t, cfg.limits) : null),
      models: (id) => (readings ? modelsWithReadings(readings, provider, id) : [])
    }
  }

  /** Primary or spare for one provider, from Orca's usage readings (see core.chooseAccount). */
  async function decide(cfg, provider, a) {
    if (!a.spare) return { account: a.account, choice: 'primary', reason: 'no spare' }
    const current = await currentAccount(provider).catch(() => null)
    const { t, status } = usageReader(cfg, provider)
    return chooseAccount({ primary: a.account, spare: a.spare, current, primaryStatus: status(a.account), spareStatus: status(a.spare), now: t })
  }

  /**
   * Switch one provider's global account, one switch at a time, skipping no-ops.
   * Resolves { switched, was }. `info` ({ cause, where, label, choice, reason }) goes to onSwitch.
   */
  function ensureSelected(provider, account, why, info = {}) {
    const run = chain.then(async () => {
      const was = await currentAccount(provider)
      if (was !== null && sameAccount(was, account)) return { switched: false, was }
      deps.log(`${provider}: select ${account} (was ${was ?? 'none'}): ${why}`)
      await deps.selectAccount(provider, account)
      lists.delete(provider)
      try {
        deps.onSwitch?.({ at: now(), provider, from: was, to: account, ...info })
      } catch (e) {
        deps.log(`after switch: ${e?.message ?? e}`)
      }
      return { switched: true, was }
    })
    chain = run.catch((e) => deps.log(`${provider}: select ${account} failed: ${e?.message ?? e}`))
    return run
  }

  /**
   * What a workspace maps to and which account each provider would get now. Switches nothing.
   * `cfg` lets a caller look even while switching is off. Returns the target plus
   * results: [{ provider, account, choice, reason, primary, spare, label, via, usage }].
   */
  async function inspect(workspaceId, cfg = config()) {
    if (!cfg) return null
    const t = await targetFor(cfg, workspaceId)
    if (!t) return null
    const results = await Promise.all(
      Object.entries(t.accounts).map(async ([provider, a]) => {
        const d = await decide(cfg, provider, a)
        const { status, forecast, models } = usageReader(cfg, provider)
        return {
          provider,
          account: d.account,
          choice: d.choice,
          reason: d.reason,
          primary: a.account,
          spare: a.spare,
          label: a.label,
          via: a.via,
          usage: {
            primary: { ...status(a.account), forecast: forecast(a.account), models: models(a.account) },
            spare: a.spare ? { ...status(a.spare), forecast: forecast(a.spare), models: models(a.spare) } : null
          }
        }
      })
    )
    return { ...t, results }
  }

  // Whether each mapped main account was at its limit when last looked at, so a usage check acts
  // only when that flips, and a choice made by hand in Orca in between is left alone.
  const limitSeen = new Map()
  const limitKey = (r) => `${r.provider}|${String(r.primary).toLowerCase()}|${String(r.spare).toLowerCase()}`
  const atLimit = (r) => r.usage?.primary?.state === 'limited'
  const noteDecisions = (view) => {
    for (const r of view?.results ?? []) if (r.spare) limitSeen.set(limitKey(r), atLimit(r))
  }

  /** `only`: the providers to select (all when omitted); the others are reported, not touched. */
  async function syncToWorkspace(workspaceId, why, only = null) {
    const view = await inspect(workspaceId)
    if (!view) return null
    const where = view.workspacePath ?? view.projectPath
    await Promise.all(
      view.results.map(async (r) => {
        if (only && !only.has(r.provider)) {
          r.switched = false
          r.was = null
          r.failed = false
          return
        }
        const which = r.spare ? ` ${r.choice}: ${r.reason}` : ''
        const info = { cause: only?.get?.(r.provider) ?? why, where, label: r.label, choice: r.choice, reason: r.spare ? r.reason : null }
        const done = await ensureSelected(r.provider, r.account, `${why} ${where} -> ${r.label} (${r.via})${which}`, info).catch(() => null)
        r.switched = done?.switched === true
        r.was = done?.was ?? null
        r.failed = done === null
      })
    )
    noteDecisions(view)
    try {
      deps.onSync?.(view, why)
    } catch (e) {
      deps.log(`after sync: ${e?.message ?? e}`)
    }
    return view
  }

  /**
   * While a project stays in focus: when the main account reaches its limit, or its limit window
   * resets, select what the project should use now, at once, instead of waiting for the next
   * focus or launch. Only those providers are touched. The first look acts only to leave a main
   * account that is at its limit. Called when Orca's usage readings file changes and once a
   * minute (a reset comes with no new reading).
   */
  let checking = false
  async function checkLimits() {
    const cfg = config()
    if (!cfg || !cfg.followFocus || checking) return null
    checking = true
    try {
      const ctx = await deps.host.call('workspace.readContext', {}).catch(() => null)
      if (!ctx?.workspaceId) return null
      const view = await inspect(ctx.workspaceId, cfg)
      if (!view) return null
      // provider -> why: 'usage limit' on the way to the spare, 'limit reset' on the way back.
      const due = new Map()
      for (const r of view.results) {
        if (!r.spare) continue
        const now = atLimit(r)
        const before = limitSeen.get(limitKey(r))
        limitSeen.set(limitKey(r), now)
        if (before === undefined ? !now : before === now) continue
        const cur = await currentAccount(r.provider, false).catch(() => null)
        if (cur !== null && sameAccount(cur, r.account)) continue
        due.set(r.provider, now ? 'usage limit' : 'limit reset')
      }
      if (due.size === 0) return null
      const why = [...due.values()].includes('usage limit') ? 'usage limit' : 'limit reset'
      return await syncToWorkspace(ctx.workspaceId, why, due)
    } finally {
      checking = false
    }
  }

  async function syncToFocus(why) {
    const ctx = await deps.host.call('workspace.readContext', {})
    if (ctx?.workspaceId) return syncToWorkspace(ctx.workspaceId, why)
    return null
  }

  function onWorkspaceChanged(payload) {
    const cfg = config()
    if (!cfg || !cfg.followFocus) return
    const id = payload?.context?.workspaceId
    if (!id) return
    // workspace.changed also fires when terminals open or close; only a new focus matters.
    if (focusTimer) clearT(focusTimer)
    focusTimer = setT(() => {
      focusTimer = null
      const changed = id !== lastFocusId
      lastFocusId = id
      if (!changed) return
      syncToWorkspace(id, 'focus').catch((e) => deps.log(`focus sync failed: ${e?.message ?? e}`))
    }, FOCUS_DEBOUNCE_MS)
  }

  function scheduleResync() {
    const cfg = config()
    if (!cfg || !cfg.followFocus) return
    if (resyncTimer) clearT(resyncTimer)
    resyncTimer = setT(() => {
      resyncTimer = null
      syncToFocus('back to focused workspace').catch((e) => deps.log(`resync failed: ${e?.message ?? e}`))
    }, RESYNC_AFTER_LAUNCH_MS)
  }

  /** Select before the pane starts, within the hook budget, then follow focus again. */
  async function selectBeforeLaunch(provider, account, why, info) {
    if (sameAccount((await currentAccount(provider).catch(() => null)) ?? '', account)) return
    const switched = ensureSelected(provider, account, why, info)
    await Promise.race([switched.catch(() => {}), new Promise((r) => setT(r, HOOK_BUDGET_MS))])
    scheduleResync()
  }

  /** agent.launch.before: terminal launches only (Orca does not hook chat launches). */
  async function onLaunch(event, next) {
    const cfg = config()
    if (!cfg || !cfg.launchHook || !event.workspaceId) return undefined
    const t = await targetFor(cfg, event.workspaceId)
    if (!t) return undefined
    const agent = String(event.agent).toLowerCase()
    const where = t.workspacePath ?? t.projectPath
    const add = { ...(t.env[agent]?.vars ?? {}) }
    const provider = providerOfAgent(agent)
    const target = provider ? t.accounts[provider] : null
    // Everything below may call the orca CLI; a slow answer must not hold the launch past the hook budget.
    const pickAccount = async () => {
      const d = await decide(cfg, provider, target)
      const chosen = d.account
      const why = `launch in ${where} -> ${target.label}`
      const info = { cause: 'launch', where, label: target.label, choice: d.choice, reason: target.spare ? d.reason : null }
      const isSystem = sameAccount(chosen, SYSTEM)
      if (provider === 'claude') {
        if (isSystem) {
          // An env var cannot unset CLAUDE_CONFIG_DIR; Orca's claude function re-reads the selection.
          await selectBeforeLaunch(provider, SYSTEM, why, info)
        } else {
          const home = profileHome(deps.orcaDataDir, chosen)
          if (deps.homeExists(home)) add.CLAUDE_CONFIG_DIR = home
          else deps.log(`claude: profile home missing, launch left unchanged: ${home}`)
        }
      } else if (provider === 'codex') {
        // Orca passes CODEX_HOME when the pane opens; ~/.codex is Codex's own default.
        const home = isSystem
          ? (deps.codexHome ?? `${deps.userHome}\\.codex`)
          : (await accountList('codex', false).catch(() => ({ accounts: [] }))).accounts.find((a) => sameAccount(a.id, chosen))?.home
        if (home) add.CODEX_HOME = home
        else await selectBeforeLaunch(provider, chosen, why, info)
      } else {
        await selectBeforeLaunch(provider, chosen, why, info)
      }
      return true
    }
    if (target) {
      const done = await Promise.race([pickAccount().catch((e) => (deps.log(`${agent}: account for launch failed: ${e?.message ?? e}`), true)), new Promise((r) => setT(() => r(false), HOOK_BUDGET_MS))])
      if (!done) deps.log(`${agent}: account for the launch in ${where} not ready in ${HOOK_BUDGET_MS} ms, launch left as Orca set it`)
    }
    if (Object.keys(add).length === 0) return undefined
    deps.log(`${agent}: launch in ${where} -> ${t.label}: ${Object.entries(add).map(([k, v]) => `${k}=${v}`).join(' ')}`)
    return next({ ...event, env: { ...event.env, ...add } })
  }

  function dispose() {
    if (focusTimer) clearT(focusTimer)
    if (resyncTimer) clearT(resyncTimer)
  }

  return {
    onWorkspaceChanged,
    onLaunch,
    syncToFocus,
    syncToWorkspace,
    checkLimits,
    inspect,
    targetFor,
    decide,
    /** Orca's accounts for a provider (cached for a minute unless `fresh`). */
    accounts: (provider, fresh = false) => accountList(provider, fresh),
    /** The account selected in Orca now. */
    current: (provider, fresh = false) => currentAccount(provider, fresh),
    dispose,
    idle: () => chain
  }
}
