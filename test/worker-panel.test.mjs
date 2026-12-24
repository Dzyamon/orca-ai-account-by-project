// The panel requests, commands, status bar item and notifications of the real worker, mounted the
// way Orca does (orca/testing). Dry run, on a copy of the fixture: no account and no real file changes.
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

const ACME = '33333333-3333-4333-8333-333333333333'
const GLOBEX = '11111111-1111-4111-8111-111111111111'
const SPARE = '22222222-2222-4222-8222-222222222222'
const FIXTURE = fileURLToPath(new URL('./fixture-orca-data/ai-account-by-project.json', import.meta.url))
const data = mkdtempSync(join(tmpdir(), 'ai-account-test-'))
const mapping = join(data, 'ai-account-by-project.json')
const readings = join(data, 'orca-usage-readings.json')
const historyFile = join(data, 'ai-account-by-project-history.json')
mkdirSync(join(data, 'claude-profiles'), { recursive: true })
writeFileSync(join(data, 'claude-profiles', 'selected-host'), join(data, 'claude-profiles', GLOBEX, 'home'))
after(() => rmSync(data, { recursive: true, force: true }))

process.env.ORCA_PROFILE_SWITCH_DRY_RUN = '1'
delete process.env.ORCA_PROFILE_SWITCH_CONFIG
delete process.env.ORCA_CLAUDE_PROFILE_POINTER
process.env.ORCA_USER_DATA_PATH = data

const { mountWorker, mockHost } = await import('orca/testing')
const main = await import('../src/worker.mjs')

const PROJECTS = [
  { id: 'p1', name: 'web', kind: 'folder', hostId: 'local', path: 'C:\\Projects\\globex' },
  { id: 'p2', name: 'side', kind: 'folder', hostId: 'local', path: 'C:\\Projects\\side' }
]
const focusOn = (path) => ({ workspaceId: `abc::${path}`, branch: '', displayName: '', terminals: [] })

/** A fresh mapping (the fixture, or `text`), no switch history, no usage readings unless `usage` is given. */
async function start({ focus = 'C:\\Projects\\side', text = null, usage = null, settings = {} } = {}) {
  if (text === null) copyFileSync(FIXTURE, mapping)
  else writeFileSync(mapping, text)
  writeFileSync(readings, JSON.stringify(usage ?? { version: 1, series: {} }))
  rmSync(historyFile, { force: true })
  const host = mockHost({
    settings,
    results: { 'workspace.readContext': focus ? focusOn(focus) : null, 'project.list': { projects: PROJECTS, truncated: false } }
  })
  return mountWorker(main, { host })
}
const saved = () => JSON.parse(readFileSync(mapping, 'utf8'))
const lastStatus = (worker) => worker.host.callsOf('statusBar.update').at(-1)
async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}
const limited = (id) => {
  const now = Math.floor(Date.now() / 1000)
  return { version: 1, series: { [`local|claude|${id}|session`]: { points: [[now - 60, 100, now + 3600]] } } }
}

test('state.get: default, Orca projects and mapped folders; the focused project; a status bar item', async () => {
  const worker = await start()
  const s = await worker.request('state.get')
  assert.deepEqual(s.entries.map((e) => e.title), ['Default (every other folder)', 'web', 'side', 'Acme (folder)'])
  assert.deepEqual([s.enabled, s.dryRun, s.hasFile, s.error, s.version !== null], [true, true, true, null, true])
  assert.deepEqual([s.notifyOnSwitch, s.statusBar], [true, true])
  assert.equal(s.focus.title, 'side')
  assert.equal(s.focus.rows[0].primary, GLOBEX)
  assert.equal(s.focus.rows[0].spare, SPARE)
  assert.equal(s.providers[0].current.toLowerCase(), GLOBEX)
  await until(() => lastStatus(worker), 'the status bar item')
  assert.deepEqual([lastStatus(worker).id, lastStatus(worker).visible], ['account', true])
  assert.match(lastStatus(worker).text, /^Claude: account 11111111$/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('mapping.set: writes the rule, keeps a backup, applies it to the focused project, tells the panel', async () => {
  const worker = await start()
  const s = await worker.request('mapping.set', { path: 'C:\\Projects\\side', label: 'side', provider: 'claude', account: ACME })
  assert.deepEqual(saved().rules.at(-1), { path: 'C:\\Projects\\side', label: 'side', accounts: { claude: ACME } })
  assert.deepEqual(s.entries[2].accounts, { claude: ACME })
  assert.equal(s.focus.rows[0].account, ACME)
  assert.ok(worker.logs.some((l) => l.includes(`[dry run] would run: orca account select --agent claude --account ${ACME}`)), worker.logs.join('\n'))
  assert.ok(worker.posts.some((p) => p.event === 'state.changed'))
  const backups = readdirSync(join(data, 'ai-account-by-project-backups'))
  assert.ok(backups.some((n) => n.startsWith('ai-account-by-project.json.ui-bak-')), backups.join())
  // Back to inheriting: the rule is gone again.
  const back = await worker.request('mapping.set', { path: 'C:\\Projects\\side', provider: 'claude', account: null })
  assert.equal(saved().rules.length, 2)
  assert.equal(back.entries[2].inherited.claude.account, GLOBEX)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('mapping.set: a bad edit is refused with its reason and the file stays as it was', async () => {
  const worker = await start()
  const before = readFileSync(mapping, 'utf8')
  await assert.rejects(worker.request('mapping.set', { path: 'C:\\Projects\\side', provider: 'claude', spare: SPARE }), (e) => e.code === 'invalid_params' && /choose an account before its spare/.test(e.message))
  await assert.rejects(worker.request('mapping.set', { path: null, provider: 'gemini', account: 'x' }), (e) => e.code === 'invalid_params')
  await assert.rejects(worker.request('limits.set', { limitPercent: 500 }), (e) => e.code === 'invalid_params')
  assert.equal(readFileSync(mapping, 'utf8'), before)
  await worker.deactivate()
})

test('a mapping file with an error: shown, never overwritten', async () => {
  const worker = await start({ text: '{ "rules": [' })
  const s = await worker.request('state.get')
  assert.ok(s.error)
  assert.equal(s.focus, null)
  await assert.rejects(worker.request('enabled.set', { enabled: false }), (e) => e.code === 'conflict')
  assert.equal(readFileSync(mapping, 'utf8'), '{ "rules": [')
  await until(() => lastStatus(worker)?.text === 'AI account: mapping error', 'the error in the status bar')
  assert.match(await worker.command('sync'), /^The mapping file has an error/)
  await worker.deactivate()
})

test('enabled.set and the toggle command pause and resume switching', async () => {
  const worker = await start()
  const off = await worker.request('enabled.set', { enabled: false })
  assert.deepEqual([off.enabled, saved().enabled], [false, false])
  await until(() => lastStatus(worker)?.text === 'AI account: off', 'the paused status')
  assert.equal(await worker.command('sync'), 'Switching accounts by project is off.')
  assert.equal(await worker.command('toggle'), 'Switching accounts by project is on.')
  assert.equal(saved().enabled, true)
  assert.match(await worker.command('sync'), /^Claude: account 11111111/)
  await worker.deactivate()
})

test('limits.set and setting.set: saved where they belong; the status bar item can be hidden', async () => {
  const worker = await start()
  const s = await worker.request('limits.set', { limitPercent: 95, keepSparePercent: 70 })
  assert.deepEqual(s.limits, { limitPercent: 95, keepSparePercent: 70 })
  assert.deepEqual(saved().limits, { limitPercent: 95, keepSparePercent: 70 })
  const hidden = await worker.request('setting.set', { key: 'statusBar', value: false })
  assert.equal(hidden.statusBar, false)
  assert.equal(worker.host.data().settings.statusBar, false)
  assert.equal(lastStatus(worker).visible, false)
  await assert.rejects(worker.request('setting.set', { key: 'other', value: true }), (e) => e.code === 'invalid_params')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a usage limit moves the project to its spare: one notification, a warning in the status bar', async () => {
  const worker = await start({ usage: limited(GLOBEX) })
  const s = await worker.request('sync.now')
  assert.deepEqual([s.focus.rows[0].choice, s.focus.rows[0].account], ['spare', SPARE])
  assert.equal(s.focus.rows[0].usage.primary.state, 'limited')
  await until(() => worker.host.callsOf('notifications.show').length === 1, 'the notification')
  assert.equal(worker.host.callsOf('notifications.show')[0].title, 'Claude: using the spare account')
  assert.deepEqual([lastStatus(worker).text, lastStatus(worker).tone], ['Claude: account 22222222 (spare)', 'warning'])
  await worker.request('sync.now')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(worker.host.callsOf('notifications.show').length, 1)
  // The limit is over: back on the main account, and that is said once too.
  writeFileSync(readings, JSON.stringify({ version: 1, series: {} }))
  writeFileSync(readings, JSON.stringify({ version: 1, series: { [`local|claude|${GLOBEX}|session`]: { points: [[Math.floor(Date.now() / 1000) - 5, 3, Math.floor(Date.now() / 1000) + 3600]] } } }))
  await worker.request('sync.now')
  await until(() => worker.host.callsOf('notifications.show').length === 2, 'the second notification')
  assert.equal(worker.host.callsOf('notifications.show')[1].title, 'Claude: back on the main account')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('notifications can be switched off', async () => {
  const worker = await start({ usage: limited(GLOBEX), settings: { notifyOnSwitch: false } })
  const s = await worker.request('sync.now')
  assert.equal(s.notifyOnSwitch, false)
  assert.equal(s.focus.rows[0].choice, 'spare')
  await until(() => lastStatus(worker)?.tone === 'warning', 'the status bar')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(worker.host.callsOf('notifications.show').length, 0)
  await worker.deactivate()
})

test('no mapping file yet: the first choice in the panel creates it', async () => {
  const worker = await start()
  rmSync(mapping)
  const none = await worker.request('state.get')
  assert.deepEqual([none.hasFile, none.entries.length, none.focus], [false, 3, null])
  assert.match(await worker.command('sync'), /^No mapping yet/)
  const s = await worker.request('mapping.set', { path: null, provider: 'claude', account: 'system' })
  assert.equal(s.hasFile, true)
  assert.deepEqual(saved(), { enabled: true, followFocus: true, launchHook: true, default: { accounts: { claude: 'system' } }, rules: [] })
  await worker.deactivate()
})

const switches = () => JSON.parse(readFileSync(historyFile, 'utf8')).switches

test('switch history: each switch is kept beside the mapping, newest first, ten at most, and shown in the panel', async () => {
  // Under the limit at start (at the limit, the start-up usage check would already switch).
  const worker = await start()
  assert.deepEqual((await worker.request('state.get')).history, [])
  writeFileSync(readings, JSON.stringify(limited(GLOBEX)))
  await worker.request('sync.now')
  await until(() => existsSync(historyFile) && switches().length > 0, 'the history file')
  const [first] = switches()
  assert.deepEqual(
    [first.provider, first.from.toLowerCase(), first.to, first.where, first.cause, first.choice, first.dryRun],
    ['claude', GLOBEX, SPARE, 'C:\\Projects\\side', 'sync now', 'spare', true]
  )
  assert.equal(typeof first.at, 'number')
  assert.match(first.reason, /session 100%/)
  let s = await worker.request('state.get')
  assert.deepEqual(
    [s.history.length, s.history[0].name, s.history[0].toLabel, s.history[0].why, s.history[0].choice, s.history[0].dryRun],
    [1, 'Claude', 'account 22222222', 'Sync now', 'spare', true]
  )
  assert.ok(worker.posts.some((p) => p.event === 'state.changed'))
  // Dry run selects nothing, so every sync counts as a switch again: the file stops at ten.
  for (let i = 0; i < 11; i++) await worker.request('sync.now')
  await until(() => switches().length === 10, 'ten switches')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(switches().length, 10)
  s = await worker.request('state.get')
  assert.equal(s.history.length, 10)
  assert.ok(s.history.every((h, i) => i === 0 || s.history[i - 1].at >= h.at))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('switch history: a broken history file is read as empty and replaced by the next switch', async () => {
  const worker = await start()
  writeFileSync(historyFile, '{ "switches": [')
  assert.deepEqual((await worker.request('state.get')).history, [])
  writeFileSync(readings, JSON.stringify(limited(GLOBEX)))
  await worker.request('sync.now')
  await until(() => readFileSync(historyFile, 'utf8').includes('"version": 1'), 'the rewritten history file')
  assert.equal(switches().length, 1)
  await worker.deactivate()
})

test('state.get: when the focused account reaches its limit at this rate', async () => {
  const now = Math.floor(Date.now() / 1000)
  const reset = now + 3 * 3600
  const usage = {
    version: 1,
    series: {
      [`local|claude|${GLOBEX}|session`]: { points: [[now - 1800, 40, reset], [now - 900, 55, reset], [now - 60, 69, reset]] },
      [`local|claude|${GLOBEX}|weekly`]: { points: [[now - 600, 21, now + 4 * 86400]] }
    }
  }
  const worker = await start({ usage })
  const s = await worker.request('state.get')
  const main = s.focus.rows[0].usage.primary
  assert.deepEqual([main.state, main.pct, main.limitWindow], ['ok', 69, 'session'])
  assert.ok(Math.abs(main.limitAt - (now + 1800) * 1000) < 90_000, String(main.limitAt))
  assert.equal(s.focus.rows[0].usage.spare.limitAt, null)
  // A dry run lists no accounts, so the list of all accounts is empty here (mapping.test.mjs covers it filled).
  assert.deepEqual(s.overview, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('limits.set: "stay on the spare until below" cannot be saved above "move to the spare at"', async () => {
  const worker = await start()
  await worker.request('limits.set', { limitPercent: 80, keepSparePercent: 70 })
  const before = readFileSync(mapping, 'utf8')
  await assert.rejects(worker.request('limits.set', { keepSparePercent: 95 }), (e) => e.code === 'invalid_params' && /cannot be higher than/.test(e.message))
  assert.equal(readFileSync(mapping, 'utf8'), before)
  // Lowering the limit under the saved value takes that value down with it.
  const s = await worker.request('limits.set', { limitPercent: 60 })
  assert.deepEqual(s.limits, { limitPercent: 60, keepSparePercent: 60 })
  assert.deepEqual(saved().limits, { limitPercent: 60, keepSparePercent: 60 })
  await worker.deactivate()
})

test('open command: finds its own key, opens the panel through the Orca CLI, and says so in plain words', async () => {
  const listed = { plugins: [{ pluginKey: 'local.ai-account-by-project', version: '0.6.0', status: 'running', panels: [{ id: 'accounts' }] }] }
  const calls = []
  const me = { id: 'ai-account-by-project', version: '0.6.0', dir: '', key: null }
  const run = async (args) => (calls.push(args.join(' ')), args[1] === 'list' ? listed : {})
  assert.match(await main.openOwnPanel(run, me), /panel is open/)
  assert.deepEqual(calls, ['plugin list', 'plugin open local.ai-account-by-project --panel accounts'])
  await main.openOwnPanel(run, me)
  assert.equal(calls.length, 3, 'the key is asked for once')
  assert.equal(calls[2], 'plugin open local.ai-account-by-project --panel accounts')

  const refuse = (code, message) => async (args) => {
    if (args[1] === 'list') return listed
    throw Object.assign(new Error(message), { code })
  }
  assert.match(await main.openOwnPanel(refuse('no_workspace', 'No workspace is open.'), me), /^Open a project in Orca first/)
  assert.equal(me.key, null, 'a failure forgets the key')
  assert.match(await main.openOwnPanel(refuse('plugin_not_running', 'The plugin is disabled.'), me), /^The panel could not be opened: The plugin is disabled\./)
  assert.match(await main.openOwnPanel(async () => ({ plugins: [] }), me), /^Orca does not list this plugin/)
  assert.match(await main.openOwnPanel(async () => { throw new Error('spawn orca ENOENT') }, me), /could not be opened: spawn orca ENOENT/)
})

test('open command in a dry run only logs, and the status bar item points at it', async () => {
  const worker = await start()
  assert.equal(await worker.command('open'), 'Dry run: the panel was not opened.')
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual(manifest.contributes.commands.map((c) => c.id), ['open', 'sync', 'toggle'])
  assert.equal(manifest.contributes.statusBarItems[0].command, 'open')
})

test('switch history: an account changed in Orca, not by the plugin, is kept too', async () => {
  const pointerFile = join(data, 'claude-profiles', 'selected-host')
  const homeOf = (id) => join(data, 'claude-profiles', id, 'home')
  const worker = await start()
  try {
    // The first look only notes the account in use.
    await until(() => existsSync(historyFile) && JSON.parse(readFileSync(historyFile, 'utf8')).seen?.claude === GLOBEX, 'the account noted')
    await new Promise((r) => setTimeout(r, 600)) // past the start-up focus sync, which would select the project's account again
    assert.deepEqual(switches(), [])
    // Picked in Orca's account menu: the file Orca keeps for Claude changes.
    const drawn = worker.host.callsOf('statusBar.update').length
    writeFileSync(pointerFile, homeOf(SPARE))
    await until(() => switches().length === 1, 'the change from the account file')
    await until(() => worker.host.callsOf('statusBar.update').length > drawn, 'the status bar item drawn again')
    const [h] = switches()
    assert.deepEqual([h.provider, h.from, h.to, h.cause, h.where], ['claude', GLOBEX, SPARE, 'outside', null])
    let s = await worker.request('state.get')
    assert.deepEqual([s.history.length, s.history[0].why, s.history[0].choice], [1, 'changed in Orca, not by this plugin', 'primary'])
    // Looking again changes nothing; a second change is a second row, newest first.
    await worker.request('state.get')
    assert.equal(switches().length, 1)
    writeFileSync(pointerFile, homeOf(ACME))
    s = await worker.request('state.get')
    assert.deepEqual(s.history.map((x) => [x.from, x.to]), [[SPARE, ACME], [GLOBEX, SPARE]])
    await until(() => true, '')
    await new Promise((r) => setTimeout(r, 400)) // the watch may fire too: still two rows
    assert.equal(switches().length, 2)
  } finally {
    writeFileSync(pointerFile, homeOf(GLOBEX))
    await worker.deactivate()
  }
})

test('usage readings: the main account reaching its limit while the project stays in focus moves it to the spare', async () => {
  const worker = await start({ focus: 'C:\\Projects\\globex' })
  try {
    await worker.request('state.get')
    await new Promise((r) => setTimeout(r, 600)) // past the start-up check and the focus debounce
    assert.deepEqual(switches(), [])
    // Orca writes a new reading: nothing else happens, no focus change, no sync.
    writeFileSync(readings, JSON.stringify(limited(GLOBEX)))
    await until(() => existsSync(historyFile) && switches().length > 0, 'a switch from the readings file')
    const [h] = switches()
    assert.deepEqual([h.from.toLowerCase(), h.to, h.cause, h.choice], [GLOBEX, SPARE, 'usage limit', 'spare'])
    assert.match(h.reason, /session 100%/)
  } finally {
    await worker.deactivate()
  }
})
