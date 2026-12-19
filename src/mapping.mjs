// Edits to the mapping file's JSON and the data the panel and the status bar show. Pure: no I/O.
import { PROVIDERS, SYSTEM, accountWindows, isUnder, limitForecast, normalizePath, parseConfig, resolveTargets, sameAccount } from './core.mjs'

export const EMPTY_MAPPING = { enabled: true, followFocus: true, launchHook: true, default: {}, rules: [] }
export const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', devin: 'Devin', antigravity: 'Antigravity' }
export const DEFAULT_KEY = 'default'

const clone = (v) => JSON.parse(JSON.stringify(v))
const lastSegment = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p)

/** The v0.1 `account` form becomes `accounts.claude`; a spare goes with its primary; no empty maps. */
function tidy(entry) {
  if (typeof entry.account === 'string') entry.accounts = { claude: entry.account, ...(entry.accounts ?? {}) }
  delete entry.account
  for (const p of Object.keys(entry.spares ?? {})) if (!entry.accounts?.[p]) delete entry.spares[p]
  if (entry.spares && Object.keys(entry.spares).length === 0) delete entry.spares
  if (entry.accounts && Object.keys(entry.accounts).length === 0) delete entry.accounts
}

/**
 * Sets one provider's account and/or spare for a folder (`path`) or for `default` (`path: null`).
 * `account: null` removes the provider from that entry (it then inherits), `spare: null` removes
 * the spare, `undefined` leaves the value alone. Returns a new object; throws what parseConfig
 * throws when the result would not be a valid mapping.
 */
export function setEntry(raw, { path = null, label, provider, account, spare }) {
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}" (known: ${PROVIDERS.join(', ')})`)
  const next = clone(raw ?? EMPTY_MAPPING)
  next.rules = Array.isArray(next.rules) ? next.rules : []
  let entry
  if (path === null) {
    if (!next.default || typeof next.default !== 'object') next.default = {}
    entry = next.default
  } else {
    if (typeof path !== 'string' || path.trim() === '') throw new Error('a folder path is required')
    entry = next.rules.find((r) => r && normalizePath(r.path) === normalizePath(path))
    if (!entry) next.rules.push((entry = { path, label: label ?? lastSegment(path) }))
  }
  tidy(entry)
  if (account === null) {
    if (entry.accounts) delete entry.accounts[provider]
    if (entry.spares) delete entry.spares[provider]
  } else if (account !== undefined) {
    entry.accounts = { ...(entry.accounts ?? {}), [provider]: String(account) }
    if (entry.spares?.[provider] && sameAccount(entry.spares[provider], String(account))) delete entry.spares[provider]
  }
  if (spare === null) {
    if (entry.spares) delete entry.spares[provider]
  } else if (spare !== undefined) {
    if (!entry.accounts?.[provider]) throw new Error(`${PROVIDER_NAMES[provider]}: choose an account before its spare`)
    entry.spares = { ...(entry.spares ?? {}), [provider]: String(spare) }
  }
  tidy(entry)
  // A folder that names nothing any more is no longer a rule.
  if (path !== null && !entry.accounts && !entry.env) next.rules = next.rules.filter((r) => r !== entry)
  parseConfig(JSON.stringify(next))
  return next
}

export function setLimits(raw, { limitPercent, keepSparePercent }) {
  const next = clone(raw ?? EMPTY_MAPPING)
  next.limits = next.limits && typeof next.limits === 'object' ? next.limits : {}
  if (limitPercent !== undefined) next.limits.limitPercent = limitPercent
  if (keepSparePercent !== undefined) next.limits.keepSparePercent = keepSparePercent
  parseConfig(JSON.stringify(next))
  const limit = next.limits.limitPercent ?? 100
  const keep = next.limits.keepSparePercent ?? 90
  if (keep > limit) {
    // Asked for outright: refuse. A lower limit under the value already saved: bring that down with it.
    if (keepSparePercent !== undefined) throw new Error(`Stay on the spare until below ${keep}% cannot be higher than move to the spare at ${limit}%.`)
    next.limits.keepSparePercent = limit
  }
  return next
}

export function setEnabled(raw, enabled) {
  const next = clone(raw ?? EMPTY_MAPPING)
  next.enabled = enabled !== false
  parseConfig(JSON.stringify(next))
  return next
}

/** What to call an account on screen: its Orca label, else its email, else the start of its id. */
export function accountLabel(list, id) {
  if (id === null || id === undefined) return 'none'
  if (sameAccount(id, SYSTEM)) return 'System default'
  const a = (list?.accounts ?? []).find((x) => sameAccount(x.id, id))
  return a?.label ?? a?.email ?? `account ${String(id).slice(0, 8)}`
}

/** The switcher's reason in the words the panel and the README use. */
export const plainReason = (reason) => String(reason ?? '').replace(/\bprimary\b/g, 'main account')

const usage = (u) => ({
  state: u?.state ?? 'unknown',
  window: u?.window ?? null,
  pct: u?.pct ?? null,
  resetsAt: u?.resetsAt ?? null,
  at: u?.at ?? null,
  // When it reaches its limit at the recent rate, if there is anything to say (core limitForecast).
  limitAt: u?.forecast?.limitAt ?? null,
  limitWindow: u?.forecast?.window ?? null
})

const DEFAULT_LIMITS = { limitPercent: 100, keepSparePercent: 90, windows: ['session', 'weekly'] }

/**
 * Every account of every provider on screen with each usage window Orca has a reading for.
 * System default is listed only when it is the selected account or has readings of its own.
 */
export function accountsOverview({ providers, readings, now, limits = DEFAULT_LIMITS }) {
  const out = []
  for (const p of providers) {
    if (!p.shown) continue
    const row = (id, label) => {
      const forecast = limitForecast(readings, p.id, id, now, limits)
      return {
        id,
        label,
        selected: p.current !== null && sameAccount(p.current, id),
        windows: accountWindows(readings, p.id, id, now, limits),
        limitAt: forecast?.limitAt ?? null,
        limitWindow: forecast?.window ?? null
      }
    }
    const accounts = p.accounts.map((a) => row(a.id, a.label))
    if (p.hasSystem) {
      const system = row(SYSTEM, 'System default')
      if (system.selected || system.windows.length > 0) accounts.unshift(system)
    }
    if (accounts.length > 0) out.push({ provider: p.id, name: p.name, accounts })
  }
  return out
}

const CAUSES = {
  focus: 'project in focus',
  'back to focused workspace': 'back to the project in focus',
  launch: 'agent started',
  'mapping changed': 'mapping changed',
  'limits changed': 'usage limits changed',
  'switched on': 'switching turned on',
  'sync now': 'Sync now',
  'usage limit': 'usage limit',
  'limit reset': 'limit reset',
  outside: 'changed in Orca, not by this plugin'
}

/** The newest switches first, in the shape the panel shows; anything malformed in the file is dropped. */
export function historyRows(history, limit = 10) {
  const rows = Array.isArray(history) ? history : []
  return rows
    .filter((h) => h && typeof h.at === 'number' && typeof h.provider === 'string' && typeof h.to === 'string')
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((h) => ({
      at: h.at,
      provider: h.provider,
      name: PROVIDER_NAMES[h.provider] ?? h.provider,
      from: h.from ?? null,
      fromLabel: h.fromLabel ?? null,
      to: h.to,
      toLabel: h.toLabel ?? `account ${String(h.to).slice(0, 8)}`,
      where: h.where ?? null,
      label: h.label ?? null,
      // Before v0.6.4 the move back to the main account was also saved as 'usage limit'.
      why: (h.cause === 'usage limit' && h.choice !== 'spare' ? CAUSES['limit reset'] : CAUSES[h.cause]) ?? (typeof h.cause === 'string' && h.cause ? h.cause : 'project'),
      choice: h.choice === 'spare' ? 'spare' : 'primary',
      reason: h.reason ? plainReason(h.reason) : null,
      dryRun: h.dryRun === true
    }))
}

/** One line per provider for the focused workspace, from switcher.inspect(). */
export function focusRows(view, lists = {}) {
  return (view?.results ?? []).map((r) => ({
    provider: r.provider,
    name: PROVIDER_NAMES[r.provider] ?? r.provider,
    account: r.account,
    accountLabel: accountLabel(lists[r.provider], r.account),
    choice: r.choice,
    reason: plainReason(r.reason),
    from: r.label,
    primary: r.primary,
    primaryLabel: accountLabel(lists[r.provider], r.primary),
    spare: r.spare ?? null,
    spareLabel: r.spare ? accountLabel(lists[r.provider], r.spare) : null,
    usage: { primary: usage(r.usage?.primary), spare: r.spare ? usage(r.usage?.spare) : null },
    spareLacks: spareLacks(r),
    spareNote: r.spare ? lacksSentence(accountLabel(lists[r.provider], r.spare), spareLacks(r)) || null : null
  }))
}

/**
 * Models the main account has a usage reading for and the spare has none: the spare may not
 * offer them (a plan without that model), so chats that use one need another model there.
 */
export function spareLacks(r) {
  if (!r?.spare) return []
  const have = new Set((r.usage?.spare?.models ?? []).map((m) => m.toLowerCase()))
  return (r.usage?.primary?.models ?? []).filter((m) => !have.has(m.toLowerCase()))
}

/** "Fable", "Fable or Opus": for the sentences below. */
export const modelList = (names) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`)
export const lacksSentence = (label, names) =>
  names.length === 0 ? '' : `${label} has no ${modelList(names)} usage, so it may not offer ${names.length > 1 ? 'them' : 'it'}: pick another model in chats that use ${names.length > 1 ? 'them' : 'it'}.`

/**
 * The rows with the account Orca has selected now (`current`: per provider), where that is not
 * the one chosen for the project: someone picked another account in Orca since the last sync.
 */
export function selectedRows(rows, current = {}, lists = {}) {
  return (rows ?? []).map((r) => {
    const cur = current[r.provider]
    if (typeof cur !== 'string' || cur === '' || sameAccount(cur, r.account)) return r
    const choice = r.spare && sameAccount(cur, r.spare) ? 'spare' : sameAccount(cur, r.primary) ? 'primary' : 'other'
    return { ...r, selected: cur, selectedLabel: accountLabel(lists[r.provider], cur), selectedChoice: choice }
  })
}

const STATUS_NOTE = 'Chats use it from their next message; running terminal agents keep theirs.'
/** Orca refuses a status bar tooltip longer than this. */
export const TOOLTIP_MAX = 256

/** Joins tooltip lines within TOOLTIP_MAX: drops the note, then the place, then cuts the rest. */
export function fitTooltip(where, lines, note = STATUS_NOTE) {
  for (const parts of [[where, ...lines, note], [where, ...lines], lines]) {
    const text = parts.filter(Boolean).join('\n')
    if (text.length <= TOOLTIP_MAX) return text
  }
  return lines.join('\n').slice(0, TOOLTIP_MAX - 1) + '…'
}

/**
 * Status bar item: text, tone and tooltip for the focused workspace. It names the account that
 * is selected in Orca now, which selectedRows() adds when it is not the project's choice.
 */
export function statusLine({ enabled, error, rows, where }) {
  if (error) return { text: 'AI account: mapping error', tone: 'danger', tooltip: error }
  if (!enabled) return { text: 'AI account: off', tone: 'neutral', tooltip: 'Switching accounts by project is off.' }
  if (!rows || rows.length === 0) return { text: 'AI account: not set', tone: 'neutral', tooltip: where ? `No account is mapped for ${where}.` : 'No project in focus.' }
  const first = rows[0]
  const more = rows.length > 1 ? ` +${rows.length - 1}` : ''
  const choice = (r) => r.selectedChoice ?? r.choice
  const onSpare = rows.some((r) => choice(r) === 'spare')
  const lines = rows.map((r) =>
    r.selected
      ? `${r.name}: ${r.selectedLabel} (selected in Orca; project uses ${r.accountLabel})`
      : `${r.name}: ${r.accountLabel}${r.spare ? ` (${r.reason})` : ''}${choice(r) === 'spare' && r.spareLacks?.length ? `. ${lacksSentence(r.spareLabel ?? 'The spare', r.spareLacks)}` : ''}`
  )
  return {
    text: `${first.name}: ${first.selectedLabel ?? first.accountLabel}${choice(first) === 'spare' ? ' (spare)' : ''}${more}`,
    tone: onSpare ? 'warning' : 'neutral',
    tooltip: fitTooltip(where, lines)
  }
}

/**
 * Everything the panel shows.
 * raw / cfg / error: the mapping file as read (cfg null when it is invalid); lists: per provider
 * { active, accounts, error? }; current: per provider the account selected in Orca now;
 * projects: Orca's project.list rows; view: switcher.inspect() of the focused workspace.
 */
export function buildPanelState({ version, configPath, hasFile, raw, cfg, error, lists = {}, current = {}, projects = [], view = null, notifyOnSwitch = true, statusBar = true, readings = null, now = Date.now(), history = [] }) {
  const source = raw ?? EMPTY_MAPPING
  const rules = Array.isArray(source.rules) ? source.rules.filter((r) => r && typeof r.path === 'string') : []
  const own = (e) => {
    const copy = clone(e ?? {})
    tidy(copy)
    return { accounts: copy.accounts ?? {}, spares: copy.spares ?? {} }
  }
  const inherited = (path, mine) => {
    if (!cfg || path === null) return {}
    const t = resolveTargets(cfg, { workspacePath: path })
    const out = {}
    for (const [p, a] of Object.entries(t.accounts)) {
      if (!mine[p]) out[p] = { account: a.account, label: accountLabel(lists[p], a.account), spare: a.spare ?? null, spareLabel: a.spare ? accountLabel(lists[p], a.spare) : null, from: a.label }
    }
    return out
  }
  const entries = [{ key: DEFAULT_KEY, path: null, title: 'Default (every other folder)', kind: 'default', ...own(source.default), inherited: {} }]
  const seen = new Set()
  for (const p of projects) {
    if (!p || typeof p.path !== 'string' || (p.hostId && p.hostId !== 'local')) continue
    const key = normalizePath(p.path)
    if (!key || seen.has(key)) continue
    const rule = rules.find((r) => normalizePath(r.path) === key)
    if (p.hidden && !rule) continue
    seen.add(key)
    const mine = own(rule)
    entries.push({ key, path: p.path, title: p.name ?? lastSegment(p.path), kind: 'project', ...mine, inherited: inherited(p.path, mine.accounts) })
  }
  for (const r of rules) {
    const key = normalizePath(r.path)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const mine = own(r)
    entries.push({ key, path: r.path, title: `${r.label ?? lastSegment(r.path)} (folder)`, kind: 'rule', ...mine, inherited: inherited(r.path, mine.accounts) })
  }

  const mapped = new Set()
  for (const e of entries) for (const p of Object.keys(e.accounts)) mapped.add(p)
  const providers = PROVIDERS.map((id) => {
    const list = lists[id] ?? { active: null, accounts: [] }
    return {
      id,
      name: PROVIDER_NAMES[id],
      // Claude always; another provider once Orca manages an account for it or the mapping names it.
      shown: id === 'claude' || list.accounts.length > 0 || mapped.has(id),
      hasSystem: id !== 'antigravity',
      accounts: list.accounts.map((a) => ({ id: a.id, label: a.label ?? a.email ?? a.id })),
      current: current[id] ?? null,
      currentLabel: accountLabel(list, current[id] ?? null),
      error: list.error ?? null
    }
  })

  let focus = null
  if (view) {
    const where = view.workspacePath ?? view.projectPath ?? null
    const holds = (e) => e.path !== null && (isUnder(view.workspacePath ?? '', e.path) || isUnder(view.projectPath ?? '', e.path))
    const best = entries.filter(holds).sort((a, b) => b.key.length - a.key.length)[0]
    focus = { key: best?.key ?? DEFAULT_KEY, title: best?.title ?? lastSegment(where ?? ''), path: where, rows: focusRows(view, lists) }
  }
  const limits = cfg?.limits ?? DEFAULT_LIMITS
  return {
    version,
    configPath,
    hasFile: hasFile === true,
    error: error ?? null,
    enabled: cfg ? cfg.enabled : source.enabled !== false,
    notifyOnSwitch: notifyOnSwitch !== false,
    statusBar: statusBar !== false,
    limits: { limitPercent: limits.limitPercent, keepSparePercent: limits.keepSparePercent },
    providers,
    entries,
    focus,
    overview: accountsOverview({ providers, readings, now, limits }),
    history: historyRows(history)
  }
}
