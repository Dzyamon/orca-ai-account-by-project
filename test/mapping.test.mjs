// The mapping edits the panel makes, and the data it and the status bar show.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseConfig } from '../src/core.mjs'
import { accountLabel, accountsOverview, buildPanelState, focusRows, historyRows, plainReason, selectedRows, setEnabled, setEntry, setLimits, statusLine } from '../src/mapping.mjs'

const ACME = '33333333-3333-4333-8333-333333333333'
const GLOBEX = '11111111-1111-4111-8111-111111111111'
const SPARE = '22222222-2222-4222-8222-222222222222'
const text = readFileSync(new URL('./fixture-orca-data/ai-account-by-project.json', import.meta.url), 'utf8')
const raw = () => JSON.parse(text)
const lists = { claude: { active: GLOBEX, accounts: [{ id: GLOBEX, label: 'One' }, { id: SPARE, email: 'two@example.com' }, { id: ACME, label: 'Three' }] } }

test('setEntry: a new folder becomes a rule, the input is not changed', () => {
  const before = raw()
  const next = setEntry(before, { path: 'C:\\Projects\\new', provider: 'claude', account: ACME })
  assert.deepEqual(before, raw())
  assert.deepEqual(next.rules.at(-1), { path: 'C:\\Projects\\new', label: 'new', accounts: { claude: ACME } })
  assert.equal(next.rules.length, 3)
})

test('setEntry: an existing folder is found whatever the case or slashes, and keeps its other providers', () => {
  const next = setEntry(raw(), { path: 'c:/projects/acme/', provider: 'codex', account: 'system' })
  assert.equal(next.rules.length, 2)
  assert.deepEqual(next.rules[0].accounts, { claude: ACME, codex: 'system' })
})

test('setEntry: account null removes the provider and its spare; a rule that names nothing goes', () => {
  const next = setEntry(raw(), { path: 'C:\\Projects\\globex', provider: 'claude', account: null })
  assert.deepEqual(next.rules.map((r) => r.path), ['C:\\Projects\\acme'])
  const def = setEntry(raw(), { path: null, provider: 'claude', account: null })
  assert.deepEqual(def.default, { label: 'Globex Main' })
  assert.equal(def.rules.length, 2)
})

test('setEntry: a rule that still carries env stays when its last account goes', () => {
  const withEnv = raw()
  withEnv.rules[0].env = { gemini: { GEMINI_CLI_HOME: 'C:\\g' } }
  const next = setEntry(withEnv, { path: 'C:\\Projects\\acme', provider: 'claude', account: null })
  assert.deepEqual(next.rules[0], { path: 'C:\\Projects\\acme', label: 'Acme', env: { gemini: { GEMINI_CLI_HOME: 'C:\\g' } } })
})

test('setEntry: spares need an account of their own, and never equal it', () => {
  assert.throws(() => setEntry(raw(), { path: 'C:\\Projects\\new', provider: 'claude', spare: SPARE }), /choose an account before its spare/)
  const spare = setEntry(raw(), { path: 'C:\\Projects\\acme', provider: 'claude', spare: SPARE })
  assert.deepEqual(spare.rules[0].spares, { claude: SPARE })
  const none = setEntry(spare, { path: 'C:\\Projects\\acme', provider: 'claude', spare: null })
  assert.equal(none.rules[0].spares, undefined)
  // The spare becomes the account: the spare entry is dropped rather than left pointing at itself.
  const swapped = setEntry(raw(), { path: null, provider: 'claude', account: SPARE.toUpperCase() })
  assert.equal(swapped.default.spares, undefined)
})

test('setEntry: the v0.1 `account` form is converted, unknown providers are refused', () => {
  const old = { default: { account: GLOBEX }, rules: [{ path: 'C:\\a', account: ACME }] }
  const next = setEntry(old, { path: 'C:\\a', provider: 'codex', account: 'system' })
  assert.deepEqual(next.rules[0].accounts, { claude: ACME, codex: 'system' })
  assert.equal(next.rules[0].account, undefined)
  assert.throws(() => setEntry(raw(), { path: null, provider: 'gemini', account: 'x' }), /unknown provider/)
})

test('setEntry / setEnabled / setLimits start from an empty mapping and stay valid', () => {
  const first = setEntry(null, { path: null, provider: 'claude', account: 'system' })
  assert.deepEqual(first, { enabled: true, followFocus: true, launchHook: true, default: { accounts: { claude: 'system' } }, rules: [] })
  assert.equal(parseConfig(JSON.stringify(setEnabled(first, false))).enabled, false)
  const limits = parseConfig(JSON.stringify(setLimits(first, { limitPercent: 95 }))).limits
  assert.equal(limits.limitPercent, 95)
  assert.throws(() => setLimits(first, { limitPercent: 500 }))
})

test('accountLabel: system, label, email, then the start of the id', () => {
  assert.equal(accountLabel(lists.claude, 'SYSTEM'), 'System default')
  assert.equal(accountLabel(lists.claude, GLOBEX), 'One')
  assert.equal(accountLabel(lists.claude, SPARE), 'two@example.com')
  assert.equal(accountLabel(lists.claude, 'abcdef0123456789'), 'account abcdef01')
  assert.equal(accountLabel(lists.claude, null), 'none')
})

const view = (choice) => ({
  workspacePath: 'C:\\Projects\\globex\\app',
  projectPath: 'C:\\Projects\\globex',
  results: [
    {
      provider: 'claude',
      account: choice === 'spare' ? SPARE : GLOBEX,
      choice,
      reason: choice === 'spare' ? 'primary limited: session 100%' : 'primary ok: session 6%',
      primary: GLOBEX,
      spare: SPARE,
      label: 'Globex Main',
      via: 'rule',
      usage: { primary: { state: choice === 'spare' ? 'limited' : 'ok', window: 'session', pct: choice === 'spare' ? 100 : 6, resetsAt: 5, at: 1 }, spare: { state: 'unknown' } }
    }
  ]
})

test('focusRows and statusLine: the account in use, a warning while it is the spare', () => {
  const rows = focusRows(view('spare'), lists)
  assert.equal(rows[0].accountLabel, 'two@example.com')
  assert.equal(rows[0].reason, 'main account limited: session 100%')
  assert.deepEqual(rows[0].usage.spare, { state: 'unknown', window: null, pct: null, resetsAt: null, at: null, limitAt: null, limitWindow: null })
  const line = statusLine({ enabled: true, error: null, rows, where: 'C:\\Projects\\globex\\app' })
  assert.deepEqual([line.text, line.tone], ['Claude: two@example.com (spare)', 'warning'])
  assert.match(line.tooltip, /^C:\\Projects\\globex\\app\nClaude: two@example\.com \(main account limited/)
  const ok = statusLine({ enabled: true, error: null, rows: focusRows(view('primary'), lists), where: 'x' })
  assert.deepEqual([ok.text, ok.tone], ['Claude: One', 'neutral'])
  assert.equal(statusLine({ enabled: false, rows }).text, 'AI account: off')
  assert.equal(statusLine({ enabled: true, rows: [] }).text, 'AI account: not set')
  assert.equal(statusLine({ enabled: true, error: 'bad json', rows }).tone, 'danger')
  assert.equal(plainReason('both limited; primary resets first'), 'both limited; main account resets first')
})

test('selectedRows and statusLine: the status bar names the account selected in Orca now', () => {
  const line = (choice, current) => statusLine({ enabled: true, error: null, rows: selectedRows(focusRows(view(choice), lists), current, lists), where: 'x' })
  // The project's own choice is selected, or nothing is known: the rows stay as they are.
  const rows = focusRows(view('spare'), lists)
  assert.deepEqual(selectedRows(rows, { claude: SPARE.toUpperCase() }, lists), rows)
  assert.deepEqual(selectedRows(rows, {}, lists), rows)
  assert.deepEqual(selectedRows(rows, { claude: null }, lists), rows)
  // The last sync chose the spare; the main account was picked in Orca since.
  const main = line('spare', { claude: GLOBEX })
  assert.deepEqual([main.text, main.tone], ['Claude: One', 'neutral'])
  assert.match(main.tooltip, /Claude: One \(selected in Orca; project uses two@example\.com\)/)
  // The other way round: the spare was picked in Orca.
  const spare = line('primary', { claude: SPARE })
  assert.deepEqual([spare.text, spare.tone], ['Claude: two@example.com (spare)', 'warning'])
  // An account the project does not use at all.
  const other = line('primary', { claude: ACME })
  assert.deepEqual([other.text, other.tone], ['Claude: Three', 'neutral'])
  assert.match(other.tooltip, /running terminal agents keep theirs\.$/)
})

test('buildPanelState: default, Orca projects, then other mapped folders; what each inherits', () => {
  const s = buildPanelState({
    version: '0.5.0',
    configPath: 'C:\\cfg.json',
    hasFile: true,
    raw: raw(),
    cfg: parseConfig(text),
    error: null,
    lists,
    current: { claude: GLOBEX },
    projects: [
      { id: 'p1', name: 'web', kind: 'folder', hostId: 'local', path: 'c:/projects/globex' },
      { id: 'p2', name: 'side', kind: 'folder', hostId: 'local', path: 'C:\\Projects\\side' },
      { id: 'p3', name: 'gone', kind: 'folder', hostId: 'local', path: 'C:\\Projects\\gone', hidden: true },
      { id: 'p4', name: 'far', kind: 'folder', hostId: 'ssh-1', path: '/srv/far' }
    ],
    view: view('primary')
  })
  assert.deepEqual(s.entries.map((e) => [e.kind, e.title]), [
    ['default', 'Default (every other folder)'],
    ['project', 'web'],
    ['project', 'side'],
    ['rule', 'Acme (folder)']
  ])
  assert.deepEqual(s.entries[1].accounts, { claude: GLOBEX })
  assert.deepEqual(s.entries[1].inherited, {})
  assert.deepEqual(s.entries[2].accounts, {})
  assert.deepEqual(s.entries[2].inherited.claude, { account: GLOBEX, label: 'One', spare: SPARE, spareLabel: 'two@example.com', from: 'Globex Main' })
  assert.deepEqual(s.providers.filter((p) => p.shown).map((p) => p.id), ['claude'])
  assert.equal(s.providers[0].currentLabel, 'One')
  assert.equal(s.providers.find((p) => p.id === 'antigravity').hasSystem, false)
  assert.deepEqual([s.focus.key, s.focus.title, s.focus.rows.length], [s.entries[1].key, 'web', 1])
  assert.deepEqual(s.limits, { limitPercent: 100, keepSparePercent: 90 })
  assert.equal(s.enabled, true)
})

test('buildPanelState: no file and a broken file still give the panel something to show', () => {
  const none = buildPanelState({ version: null, configPath: 'C:\\cfg.json', hasFile: false, raw: null, cfg: null, error: null })
  assert.deepEqual([none.hasFile, none.enabled, none.entries.length, none.focus], [false, true, 1, null])
  const bad = buildPanelState({ version: null, configPath: 'C:\\cfg.json', hasFile: true, raw: null, cfg: null, error: 'Unexpected token' })
  assert.equal(bad.error, 'Unexpected token')
  assert.deepEqual(bad.providers.filter((p) => p.shown).map((p) => p.id), ['claude'])
})

test('setLimits: "stay on the spare" cannot go above "move to the spare"; a lower limit takes it down', () => {
  const base = setEntry(null, { path: null, provider: 'claude', account: 'system' })
  assert.throws(() => setLimits(base, { limitPercent: 80, keepSparePercent: 95 }), /Stay on the spare until below 95% cannot be higher than move to the spare at 80%/)
  const at80 = setLimits(base, { limitPercent: 80 })
  assert.deepEqual(at80.limits, { limitPercent: 80, keepSparePercent: 80 })
  assert.throws(() => setLimits(at80, { keepSparePercent: 90 }), /cannot be higher/)
  assert.deepEqual(setLimits(at80, { keepSparePercent: 60 }).limits, { limitPercent: 80, keepSparePercent: 60 })
  // A saved value comes down with the limit; one already under it is left alone.
  assert.deepEqual(setLimits(setLimits(base, { limitPercent: 100, keepSparePercent: 90 }), { limitPercent: 85 }).limits, { limitPercent: 85, keepSparePercent: 85 })
  assert.deepEqual(setLimits(setLimits(base, { limitPercent: 100, keepSparePercent: 70 }), { limitPercent: 85 }).limits, { limitPercent: 85, keepSparePercent: 70 })
  assert.deepEqual(setLimits(base, { limitPercent: 95, keepSparePercent: 95 }).limits, { limitPercent: 95, keepSparePercent: 95 })
})

const SEC = 1_800_000_000
const NOW = SEC * 1000
const points = (series) => ({ version: 1, series: Object.fromEntries(Object.entries(series).map(([k, p]) => [k, { points: p }])) })
const readings = points({
  [`local|claude|${GLOBEX}|session`]: [[SEC - 1800, 40, SEC + 7200], [SEC - 900, 55, SEC + 7200], [SEC, 70, SEC + 7200]],
  [`local|claude|${GLOBEX}|weekly`]: [[SEC - 60, 30, SEC + 90 * 3600]],
  [`local|claude|${SPARE}|session`]: [[SEC - 7200, 100, SEC - 60]]
})
const provider = (over = {}) => ({ id: 'claude', name: 'Claude', shown: true, hasSystem: true, current: GLOBEX, accounts: [{ id: GLOBEX, label: 'One' }, { id: SPARE, label: 'two@example.com' }, { id: ACME, label: 'Three' }], ...over })

test('accountsOverview: every account with its windows, the one in use, a forecast; System default only when it matters', () => {
  const [claude, ...rest] = accountsOverview({ providers: [provider(), provider({ id: 'codex', name: 'Codex', shown: false }), provider({ id: 'opencode', name: 'OpenCode', hasSystem: false, current: null, accounts: [] })], readings, now: NOW })
  assert.deepEqual(rest, []) // a provider that is not shown, and one with no accounts
  assert.deepEqual([claude.provider, claude.name], ['claude', 'Claude'])
  assert.deepEqual(claude.accounts.map((a) => [a.label, a.selected, a.windows.map((w) => `${w.window} ${w.pct} ${w.state}`), a.limitWindow]), [
    ['One', true, ['session 70 ok', 'weekly 30 ok'], 'session'],
    ['two@example.com', false, ['session 0 ok'], null],
    ['Three', false, [], null]
  ])
  assert.equal(claude.accounts[0].limitAt, NOW + 1800e3)
  assert.equal(claude.accounts[1].windows[0].hasReset, true)
  // System default: listed first when it is the selected account, or when Orca has readings for it.
  const selected = accountsOverview({ providers: [provider({ current: 'system' })], readings, now: NOW })[0].accounts
  assert.deepEqual([selected[0].id, selected[0].label, selected[0].selected, selected.length], ['system', 'System default', true, 4])
  const read = accountsOverview({ providers: [provider()], readings: points({ 'local|claude|default|session': [[SEC - 60, 12, SEC + 3600]] }), now: NOW })[0].accounts
  assert.deepEqual([read[0].id, read[0].selected, read[0].windows[0].pct], ['system', false, 12])
  // No readings at all: the accounts are still listed.
  assert.deepEqual(accountsOverview({ providers: [provider()], readings: null, now: NOW })[0].accounts.map((a) => a.windows.length), [0, 0, 0])
})

test('historyRows: newest first, at most ten, in plain words; malformed rows are dropped', () => {
  const rows = historyRows([
    { at: 1000, provider: 'claude', from: ACME, fromLabel: 'Three', to: GLOBEX, toLabel: 'One', where: 'C:\\Projects\\globex', label: 'Globex Main', cause: 'focus', choice: 'primary', reason: null },
    { at: 3000, provider: 'claude', from: GLOBEX, fromLabel: 'One', to: SPARE, toLabel: 'two@example.com', where: 'C:\\Projects\\globex', label: 'Globex Main', cause: 'sync now', choice: 'spare', reason: 'primary limited: session 100%', dryRun: true },
    { at: 2000, provider: 'codex', to: 'cx-1', cause: 'something new' },
    { at: 'yesterday', provider: 'claude', to: GLOBEX },
    { at: 4000, provider: 'claude' },
    null
  ])
  assert.deepEqual(rows.map((r) => r.at), [3000, 2000, 1000])
  assert.deepEqual([rows[0].name, rows[0].fromLabel, rows[0].toLabel, rows[0].why, rows[0].choice, rows[0].reason, rows[0].dryRun], ['Claude', 'One', 'two@example.com', 'Sync now', 'spare', 'main account limited: session 100%', true])
  assert.deepEqual([rows[1].name, rows[1].fromLabel, rows[1].toLabel, rows[1].why, rows[1].choice, rows[1].reason, rows[1].dryRun], ['Codex', null, 'account cx-1', 'something new', 'primary', null, false])
  assert.deepEqual([rows[2].why, rows[2].label], ['project in focus', 'Globex Main'])
  const many = Array.from({ length: 14 }, (_, i) => ({ at: i + 1, provider: 'claude', to: GLOBEX }))
  assert.deepEqual(historyRows(many).map((r) => r.at), [14, 13, 12, 11, 10, 9, 8, 7, 6, 5])
  assert.deepEqual(historyRows(null), [])
  assert.deepEqual(historyRows({ switches: [] }), [])
})

test('buildPanelState: the accounts overview, the forecast of the focused account and the recent switches', () => {
  const sw = createView()
  const s = buildPanelState({
    version: '0.5.0',
    configPath: 'C:\\cfg.json',
    hasFile: true,
    raw: raw(),
    cfg: parseConfig(text),
    error: null,
    lists,
    current: { claude: GLOBEX },
    view: sw,
    readings,
    now: NOW,
    history: [{ at: NOW - 5000, provider: 'claude', from: ACME, fromLabel: 'Three', to: GLOBEX, toLabel: 'One', cause: 'focus' }]
  })
  assert.deepEqual(s.limits, { limitPercent: 100, keepSparePercent: 90 })
  assert.deepEqual(s.overview.map((g) => [g.provider, g.accounts.map((a) => a.label)]), [['claude', ['One', 'two@example.com', 'Three']]])
  assert.equal(s.overview[0].accounts[0].selected, true)
  assert.deepEqual([s.focus.rows[0].usage.primary.limitAt, s.focus.rows[0].usage.primary.limitWindow], [NOW + 1800e3, 'session'])
  assert.deepEqual([s.focus.rows[0].usage.spare.limitAt, s.focus.rows[0].usage.spare.limitWindow], [null, null])
  assert.deepEqual(s.history.map((h) => [h.fromLabel, h.toLabel, h.why]), [['Three', 'One', 'project in focus']])
  const none = buildPanelState({ version: null, configPath: 'C:\\cfg.json', hasFile: false, raw: null, cfg: null, error: null })
  assert.deepEqual([none.overview, none.history], [[], []])
})

/** What the switcher's inspect gives for the globex folder with the readings above. */
function createView() {
  const v = view('primary')
  v.results[0].usage = {
    primary: { state: 'ok', window: 'session', pct: 70, resetsAt: NOW + 7200e3, at: NOW, forecast: { window: 'session', limitAt: NOW + 1800e3 } },
    spare: { state: 'ok', window: 'session', pct: 0, resetsAt: null, at: NOW - 7200e3, forecast: null }
  }
  return v
}

test('spareLacks and the spare note: models the main account has a reading for and the spare has none', () => {
  const v = view('spare')
  v.results[0].usage.primary.models = ['Fable', 'Opus']
  v.results[0].usage.spare = { state: 'ok', models: ['opus'] }
  const [row] = focusRows(v, lists)
  assert.deepEqual(row.spareLacks, ['Fable'])
  assert.equal(row.spareNote, 'two@example.com has no Fable usage, so it may not offer it: pick another model in chats that use it.')
  assert.match(statusLine({ enabled: true, rows: [row], where: 'x' }).tooltip, /may not offer it/)
  v.results[0].usage.spare.models = []
  assert.match(focusRows(v, lists)[0].spareNote, /no Fable or Opus usage, so it may not offer them/)
  assert.equal(focusRows(view('primary'), lists)[0].spareNote, null)
})

test('statusLine: the tooltip stays within Orca\'s 256 characters, dropping the note first', async () => {
  const { statusLine, TOOLTIP_MAX } = await import('../src/mapping.mjs')
  const long = 'A rather long account name here'
  const row = (name) => ({ name, accountLabel: long, spare: 'x', spareLabel: long + ' 2', choice: 'spare', reason: 'primary limited: session 100%, resets 2026-12-18T23:50Z', spareLacks: ['Fable', 'Opus'] })
  const one = statusLine({ enabled: true, rows: [row('Claude')], where: 'C:\\Projects\\some-long-project-folder-name' })
  assert.ok(one.tooltip.length <= TOOLTIP_MAX, one.tooltip.length)
  assert.match(one.tooltip, /Fable/)
  const many = statusLine({ enabled: true, rows: ['Claude', 'Codex', 'OpenCode'].map(row), where: 'C:\\x' })
  assert.ok(many.tooltip.length <= TOOLTIP_MAX, many.tooltip.length)
  assert.ok(many.tooltip.endsWith('…'))
})

test('historyRows: the move back after a reset reads "limit reset", also for entries saved before v0.6.4', () => {
  const rows = historyRows([
    { at: 3, provider: 'claude', to: 'a', cause: 'limit reset', choice: 'primary' },
    { at: 2, provider: 'claude', to: 'a', cause: 'usage limit', choice: 'primary' },
    { at: 1, provider: 'claude', to: 'b', cause: 'usage limit', choice: 'spare' }
  ])
  assert.deepEqual(rows.map((r) => r.why), ['limit reset', 'limit reset', 'usage limit'])
})
