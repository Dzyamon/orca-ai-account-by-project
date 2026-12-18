// The mapping edits the panel makes, and the data it and the status bar show.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseConfig } from '../src/core.mjs'
import { accountLabel, buildPanelState, focusRows, plainReason, setEnabled, setEntry, setLimits, statusLine } from '../src/mapping.mjs'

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
  assert.deepEqual(rows[0].usage.spare, { state: 'unknown', window: null, pct: null, resetsAt: null, at: null })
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

test('buildPanelState: default, Orca projects, then other mapped folders; what each inherits', () => {
  const s = buildPanelState({
    version: '0.4.0',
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
