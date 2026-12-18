// Pure logic shared by the Orca plugin worker and the ops CLI. No I/O here.

export const SYSTEM = 'system'

/** Providers whose accounts Orca manages (`orca account select --agent <provider>`). */
export const PROVIDERS = ['claude', 'codex', 'opencode', 'devin', 'antigravity']

/** Agent ids in launch events that belong to an Orca account provider. */
const AGENT_PROVIDER = { claude: 'claude', codex: 'codex', opencode: 'opencode', devin: 'devin', antigravity: 'antigravity', agy: 'antigravity' }

export function providerOfAgent(agent) {
  return AGENT_PROVIDER[String(agent ?? '').toLowerCase()] ?? null
}

/** Lower-case, backslashes, no trailing separator: Windows paths compare case-insensitively. */
export function normalizePath(p) {
  if (typeof p !== 'string' || p.trim() === '') return ''
  let s = p.trim().replace(/\//g, '\\')
  if (s.startsWith('\\\\?\\')) s = s.slice(4)
  while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1)
  return s.toLowerCase()
}

/**
 * The key Orca gave this plugin (`<publisher>.<id>`), picked from `orca plugin list`: a worker is not
 * told its own key. With several copies loaded (a development folder beside an installed one), the
 * copy in `dir` wins, then a live one, then the one with this version.
 */
export function pickPluginKey(plugins, id, { dir = '', version = null, panel = null } = {}) {
  if (typeof id !== 'string' || id === '') return null
  const mine = (Array.isArray(plugins) ? plugins : []).filter((p) => {
    const key = typeof p?.pluginKey === 'string' ? p.pluginKey : ''
    if (key !== id && !key.endsWith(`.${id}`)) return false
    return !panel || (Array.isArray(p.panels) && p.panels.some((x) => x?.id === panel))
  })
  const here = normalizePath(dir)
  const score = (p) =>
    (here && normalizePath(p.source?.reference) === here ? 4 : 0) + (p.status === 'running' || p.status === 'idle' ? 2 : 0) + (version && p.version === version ? 1 : 0)
  let best = null
  for (const p of mine) if (!best || score(p) > score(best)) best = p
  return best ? best.pluginKey : null
}

/** True when `child` is `parent` or inside it. */
export function isUnder(child, parent) {
  const c = normalizePath(child)
  const p = normalizePath(parent)
  if (!c || !p) return false
  if (c === p) return true
  return c.startsWith(p.endsWith('\\') ? p : p + '\\')
}

function parseAccounts(entry, where) {
  const out = {}
  const src = entry.accounts && typeof entry.accounts === 'object' ? { ...entry.accounts } : {}
  if (typeof entry.account === 'string' && !('claude' in src)) src.claude = entry.account // v0.1 form
  for (const [provider, value] of Object.entries(src)) {
    if (!PROVIDERS.includes(provider)) throw new Error(`${where}: unknown provider "${provider}" (known: ${PROVIDERS.join(', ')})`)
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`${where}.accounts.${provider}: must be "system" or an Orca account id`)
    if (provider === 'antigravity' && value.trim().toLowerCase() === SYSTEM) throw new Error(`${where}.accounts.antigravity: Antigravity has no "system" default`)
    out[provider] = value.trim()
  }
  return out
}

/** `spares`: per provider, the account to use while that provider's primary is at its usage limit. */
function parseSpares(entry, accounts, where) {
  const out = {}
  if (entry.spares === undefined) return out
  if (!entry.spares || typeof entry.spares !== 'object') throw new Error(`${where}.spares: must map a provider to an account`)
  for (const [provider, value] of Object.entries(entry.spares)) {
    if (!PROVIDERS.includes(provider)) throw new Error(`${where}.spares: unknown provider "${provider}"`)
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`${where}.spares.${provider}: must be an Orca account id or "system"`)
    if (!accounts[provider]) throw new Error(`${where}.spares.${provider}: a spare needs a primary in ${where}.accounts.${provider}`)
    if (provider === 'antigravity' && value.trim().toLowerCase() === SYSTEM) throw new Error(`${where}.spares.antigravity: Antigravity has no "system" default`)
    if (value.trim().toLowerCase() === accounts[provider].toLowerCase()) throw new Error(`${where}.spares.${provider}: the spare must differ from the primary`)
    out[provider] = value.trim()
  }
  return out
}

function parseEnv(entry, where) {
  const out = {}
  if (entry.env === undefined) return out
  if (!entry.env || typeof entry.env !== 'object') throw new Error(`${where}.env: must map an agent id to variables`)
  for (const [agent, vars] of Object.entries(entry.env)) {
    if (!vars || typeof vars !== 'object') throw new Error(`${where}.env.${agent}: must be an object of variables`)
    out[agent.toLowerCase()] = {}
    for (const [k, v] of Object.entries(vars)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || k.toUpperCase().startsWith('ORCA_')) throw new Error(`${where}.env.${agent}.${k}: invalid name (ORCA_* is reserved by Orca)`)
      if (typeof v !== 'string') throw new Error(`${where}.env.${agent}.${k}: must be a string`)
      out[agent.toLowerCase()][k] = v
    }
  }
  return out
}

export const CONFIG_FILE = 'ai-account-by-project.json'

/** Where the mapping lives: the user's own file in Orca's data folder, never inside the plugin. */
export function defaultConfigPath(orcaDataDir) {
  return joinUnder(orcaDataDir, CONFIG_FILE)
}

/** Joins with the separator the base folder already uses, so core stays free of node imports. */
function joinUnder(base, ...parts) {
  const dir = String(base).replace(/[\\/]+$/, '')
  const sep = dir.includes('\\') || !dir.includes('/') ? '\\' : '/'
  return [dir, ...parts].join(sep)
}

/** Parses and checks the mapping file's text. Throws with a readable message on a bad file. */
export function parseConfig(text) {
  const raw = JSON.parse(text)
  if (!raw || typeof raw !== 'object') throw new Error('config must be a JSON object')
  const rules = Array.isArray(raw.rules) ? raw.rules : []
  const def = raw.default && typeof raw.default === 'object' ? raw.default : {}
  const entry = (e, where, extra) => {
    const accounts = parseAccounts(e, where)
    return { ...extra, accounts, spares: parseSpares(e, accounts, where), env: parseEnv(e, where) }
  }
  const lim = raw.limits && typeof raw.limits === 'object' ? raw.limits : {}
  const pct = (v, d, name) => {
    if (v === undefined) return d
    if (typeof v !== 'number' || v < 1 || v > 100) throw new Error(`limits.${name}: a percent from 1 to 100`)
    return v
  }
  const limitPercent = pct(lim.limitPercent, 100, 'limitPercent')
  const limits = {
    limitPercent,
    // "Stay on the spare until below" above "move to the spare at" would never let the main account
    // back in before it is limited again, so it is read as the limit itself.
    keepSparePercent: Math.min(pct(lim.keepSparePercent, 90, 'keepSparePercent'), limitPercent),
    windows: Array.isArray(lim.windows) && lim.windows.length ? lim.windows.map(String) : ['session', 'weekly']
  }
  return {
    enabled: raw.enabled !== false,
    followFocus: raw.followFocus !== false,
    launchHook: raw.launchHook !== false,
    limits,
    default: entry(def, 'default', { label: String(def.label ?? 'default') }),
    rules: rules.map((r, i) => {
      if (!r || typeof r.path !== 'string' || r.path.trim() === '') throw new Error(`rules[${i}]: "path" is required`)
      return entry(r, `rules[${i}]`, { path: r.path, label: String(r.label ?? r.path) })
    })
  }
}

function rulesFor(config, p) {
  if (!p) return []
  return config.rules.filter((r) => isUnder(p, r.path)).sort((a, b) => normalizePath(b.path).length - normalizePath(a.path).length)
}

/**
 * What a workspace should run under, per provider. Rules matching the workspace folder come
 * first (most specific first), then rules matching its project folder (worktrees Orca keeps
 * outside the project), then `default`. Each provider, and each agent's env, takes the first
 * entry that names it, so a project may name only some providers and inherit the rest.
 */
export function resolveTargets(config, { workspacePath, projectPath } = {}) {
  const chain = [
    ...rulesFor(config, workspacePath).map((r) => ({ ...r, via: 'workspace path' })),
    ...rulesFor(config, projectPath).map((r) => ({ ...r, via: 'project path' })),
    { path: null, label: config.default.label, accounts: config.default.accounts, spares: config.default.spares, env: config.default.env, via: 'default' }
  ]
  const accounts = {}
  const env = {}
  for (const entry of chain) {
    for (const [provider, account] of Object.entries(entry.accounts)) {
      // The spare comes with its primary: a rule naming a primary without a spare has none.
      if (!accounts[provider]) accounts[provider] = { account, spare: entry.spares?.[provider] ?? null, label: entry.label, matched: entry.path, via: entry.via }
    }
    for (const [agent, vars] of Object.entries(entry.env)) {
      if (!env[agent]) env[agent] = { vars, label: entry.label, matched: entry.path, via: entry.via }
    }
  }
  const top = chain[0]
  return { label: top.label, matched: top.path, via: top.via, accounts, env }
}

/** Orca worktree ids look like `<repoId>::<path>` or `<repoId>::<path>::workspace:<uuid>`. */
export function pathFromWorkspaceId(id) {
  if (typeof id !== 'string') return null
  const parts = id.split('::')
  if (parts.length < 2) return null
  const p = parts[1]
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/') ? p : null
}

/** The account a `claude-profiles/selected-host` pointer routes to: '' means System default. */
export function accountFromPointer(text) {
  const home = String(text ?? '').trim()
  if (home === '') return SYSTEM
  const m = /claude-profiles[\\/]([^\\/]+)[\\/]home[\\/]?$/i.exec(home)
  return m ? m[1] : null
}

export function profileHome(orcaDataDir, accountId) {
  return joinUnder(orcaDataDir, 'claude-profiles', accountId, 'home')
}

/**
 * Normalizes `orca account list --agent <provider> --json` results, which differ by provider,
 * to { active: id | 'system' | null, accounts: [{ id, email, label, home }] }.
 */
export function readAccountList(provider, result) {
  const o = result && typeof result === 'object' && result[provider] && typeof result[provider] === 'object' && !Array.isArray(result[provider]) ? result[provider] : result ?? {}
  const active = o.activeAccountIdsByRuntime?.host ?? o.selectedAccountId ?? o.activeAccountId ?? null
  const accounts = (Array.isArray(o.accounts) ? o.accounts : []).map((a) => ({
    id: a.id,
    email: a.email ?? null,
    label: a.displayName ?? a.label ?? null,
    home: a.home ?? a.managedHomePath ?? null
  }))
  return { active: active ?? (provider === 'antigravity' ? null : SYSTEM), accounts }
}

/** Turns an id, email or label into an account id; refuses an email or label several accounts share. */
export function findAccount(list, provider, wanted) {
  const w = String(wanted ?? '').trim()
  if (w.toLowerCase() === SYSTEM) {
    if (provider === 'antigravity') throw new Error('Antigravity has no "system" default')
    return SYSTEM
  }
  const byId = list.accounts.find((a) => a.id.toLowerCase() === w.toLowerCase())
  if (byId) return byId.id
  for (const field of ['label', 'email']) {
    const hits = list.accounts.filter((a) => (a[field] ?? '').toLowerCase() === w.toLowerCase())
    if (hits.length === 1) return hits[0].id
    if (hits.length > 1) throw new Error(`${provider}: "${w}" matches ${hits.length} accounts (${hits.map((h) => `${h.label ?? h.email} ${h.id}`).join(', ')}); pass the id or label`)
  }
  throw new Error(`${provider}: no account "${w}"; see orca account list --agent ${provider}`)
}

/** Same account? `system` and ids compare case-insensitively. */
export function sameAccount(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}

/**
 * Usage of one account from Orca's own readings (`%APPDATA%\\orca\\orca-usage-readings.json`): series
 * `local|<provider>|<account id, or "default" for System default>|<window>`, points
 * `[readAtSeconds, usedPercent, resetsAtSeconds|null]`, written by Orca from the provider's
 * rate-limit data while that account is in use.
 * Returns { state: 'limited' | 'near' | 'ok' | 'unknown', window, pct, resetsAt (ms), at (ms) }.
 */
const WINDOW_MS = { session: 5 * 3600e3, weekly: 7 * 24 * 3600e3 }

export function limitStatus(readings, provider, accountId, nowMs, limits) {
  const id = seriesId(accountId)
  const series = readings?.series ?? {}
  const rank = { ok: 0, near: 1, limited: 2 }
  let worst = null
  for (const window of limits.windows) {
    const pts = series[`local|${provider}|${id}|${window}`]?.points
    if (!Array.isArray(pts) || pts.length === 0) continue
    const [at, pct, reset] = pts[pts.length - 1]
    const resetsAt = typeof reset === 'number' ? reset * 1000 : null
    // A reading with no reset time says nothing once it is older than its window can last.
    if (resetsAt === null && nowMs - at * 1000 > (WINDOW_MS[window] ?? WINDOW_MS.weekly)) continue
    let state
    if (resetsAt !== null && resetsAt <= nowMs) state = 'ok' // that window has reset since
    else if (pct >= limits.limitPercent) state = 'limited'
    else if (pct >= limits.keepSparePercent) state = 'near'
    else state = 'ok'
    const cur = { state, window, pct, resetsAt, at: at * 1000 }
    if (!worst || rank[state] > rank[worst.state]) worst = cur
  }
  return worst ?? { state: 'unknown', window: null, pct: null, resetsAt: null, at: null }
}

const seriesId = (accountId) => (sameAccount(accountId, SYSTEM) ? 'default' : accountId)

/**
 * Models that have their own usage window for this account in Orca's readings, such as
 * `fableWeekly` -> "Fable". An account with no such reading may not offer that model at all.
 */
export function modelsWithReadings(readings, provider, accountId) {
  const prefix = `local|${provider}|${seriesId(accountId)}|`
  const out = new Set()
  for (const [key, v] of Object.entries(readings?.series ?? {})) {
    if (!key.toLowerCase().startsWith(prefix.toLowerCase()) || !Array.isArray(v?.points) || v.points.length === 0) continue
    const m = /^([a-z][a-z0-9]*?)(Weekly|Daily|Session|Monthly)$/.exec(key.slice(prefix.length))
    if (m && m[1] !== 'session' && m[1] !== 'weekly') out.add(m[1][0].toUpperCase() + m[1].slice(1))
  }
  return [...out].sort()
}

/**
 * Every usage window of one account, for the panel's overview: [{ window, pct, resetsAt (ms),
 * at (ms), state, hasReset }]. A window that has reset since its last reading is at 0% as far as
 * anyone knows, and says so with hasReset. Windows with no reading are left out.
 */
export function accountWindows(readings, provider, accountId, nowMs, limits) {
  const series = readings?.series ?? {}
  const out = []
  for (const window of limits.windows) {
    const pts = series[`local|${provider}|${seriesId(accountId)}|${window}`]?.points
    if (!Array.isArray(pts) || pts.length === 0) continue
    const [at, pct, reset] = pts[pts.length - 1]
    const resetsAt = typeof reset === 'number' ? reset * 1000 : null
    if (resetsAt === null && nowMs - at * 1000 > (WINDOW_MS[window] ?? WINDOW_MS.weekly)) continue
    const hasReset = resetsAt !== null && resetsAt <= nowMs
    const state = hasReset ? 'ok' : pct >= limits.limitPercent ? 'limited' : pct >= limits.keepSparePercent ? 'near' : 'ok'
    out.push({ window, pct: hasReset ? 0 : pct, resetsAt: hasReset ? null : resetsAt, at: at * 1000, state, hasReset })
  }
  return out
}

const FORECAST_FRESH_MS = 30 * 60e3

/**
 * When the account reaches its limit if it goes on as in the recent readings:
 * { window, limitAt (ms) }, or null when there is nothing to say. Per window it looks at the
 * readings of the running window over the last fifth of its length (one hour of a session), takes
 * the rise from the first to the last of them, and carries it forward. Null when the last reading
 * is older than half an hour (the account is not in use), when there are fewer than three readings
 * or they cover too short a time, when usage is not rising, and when the window resets first.
 */
export function limitForecast(readings, provider, accountId, nowMs, limits) {
  const series = readings?.series ?? {}
  let best = null
  for (const window of limits.windows) {
    const pts = series[`local|${provider}|${seriesId(accountId)}|${window}`]?.points
    if (!Array.isArray(pts) || pts.length < 3) continue
    const [lastAt, lastPct, lastReset] = pts[pts.length - 1]
    if (typeof lastReset !== 'number') continue
    const at = lastAt * 1000
    const resetsAt = lastReset * 1000
    if (resetsAt <= nowMs || lastPct >= limits.limitPercent || nowMs - at > FORECAST_FRESH_MS) continue
    const span = (WINDOW_MS[window] ?? WINDOW_MS.weekly) / 5
    const recent = pts.filter((p) => typeof p[2] === 'number' && Math.abs(p[2] - lastReset) <= 120 && at - p[0] * 1000 <= span)
    if (recent.length < 3) continue
    const [firstAt, firstPct] = recent[0]
    const covered = at - firstAt * 1000
    if (covered < span / 6) continue
    const perMs = (lastPct - firstPct) / covered
    if (!(perMs > 0)) continue
    const limitAt = Math.round(at + (limits.limitPercent - lastPct) / perMs)
    // Already past with no newer reading: the account stopped being used, so the rate is gone.
    if (limitAt <= nowMs || limitAt >= resetsAt) continue
    if (!best || limitAt < best.limitAt) best = { window, limitAt }
  }
  return best
}

const iso = (ms) => new Date(ms).toISOString().replace(/:\d\d\.\d+Z$/, 'Z')

function describe(st, now) {
  if (!st || st.state === 'unknown') return 'no usage reading'
  if (st.resetsAt && st.resetsAt <= now) return `${st.window} window reset at ${iso(st.resetsAt)} (last reading ${st.pct}%)`
  return `${st.window} ${st.pct}%${st.resetsAt ? `, resets ${iso(st.resetsAt)}` : ''}`
}

/**
 * Primary or spare? Primary unless it is limited; the spare while the primary is limited (or, if
 * the spare is already in use, while the primary is still near its limit in the same window);
 * the primary again once its window has reset. With no reading for the primary, keep whichever of
 * the two is selected now (a spare is never flipped back blindly).
 */
export function chooseAccount({ primary, spare, current, primaryStatus, spareStatus, now = Date.now() }) {
  if (!spare) return { account: primary, choice: 'primary', reason: 'no spare' }
  const onSpare = current !== null && current !== undefined && sameAccount(current, spare)
  const onPrimary = current !== null && current !== undefined && sameAccount(current, primary)
  const p = primaryStatus ?? { state: 'unknown' }
  if (p.state === 'limited') {
    if (spareStatus?.state === 'limited' && (spareStatus.resetsAt ?? Infinity) > (p.resetsAt ?? Infinity)) {
      return { account: primary, choice: 'primary', reason: `both limited; primary resets first (primary ${describe(p, now)}, spare ${describe(spareStatus, now)})` }
    }
    return { account: spare, choice: 'spare', reason: `primary limited: ${describe(p, now)}` }
  }
  if (p.state === 'near' && onSpare) return { account: spare, choice: 'spare', reason: `spare in use and primary still near its limit: ${describe(p, now)}` }
  if (p.state === 'unknown') {
    if (onSpare) return { account: spare, choice: 'spare', reason: 'no usage reading for the primary: keeping the spare that is selected' }
    if (onPrimary) return { account: primary, choice: 'primary', reason: 'no usage reading for the primary: keeping the primary that is selected' }
    return { account: primary, choice: 'primary', reason: 'no usage reading for the primary and neither is selected: primary' }
  }
  return { account: primary, choice: 'primary', reason: `primary ok: ${describe(p, now)}` }
}
