import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { accountFromPointer, accountWindows, chooseAccount, defaultConfigPath, findAccount, limitForecast, limitStatus, isUnder, parseConfig, pathFromWorkspaceId, pickPluginKey, profileHome, providerOfAgent, readAccountList, resolveTargets } from '../src/core.mjs'

const ACME = '33333333-3333-4333-8333-333333333333'
const GLOBEX = '11111111-1111-4111-8111-111111111111'
const SPARE = '22222222-2222-4222-8222-222222222222'
const config = parseConfig(readFileSync(new URL('./fixture-orca-data/ai-account-by-project.json', import.meta.url), 'utf8'))
const claudeOf = (p, extra = {}) => resolveTargets(config, { workspacePath: p, ...extra }).accounts.claude

test('acme folder, its subfolders and any case resolve to the Acme Claude profile', () => {
  for (const p of ['C:\\Projects\\acme', 'c:/projects/ACME/', 'C:\\Projects\\acme\\repo\\sub']) assert.equal(claudeOf(p).account, ACME, p)
})

test('globex resolves to Globex Main', () => {
  const r = claudeOf('C:\\Projects\\globex\\app')
  assert.equal(r.account, GLOBEX)
  assert.equal(r.via, 'workspace path')
})

test('everything else falls back to the default', () => {
  for (const p of ['C:\\Users\\user', 'C:\\Projects\\other\\thing', 'C:\\Projects\\sidework', 'C:\\Projects\\acme-other']) {
    assert.equal(claudeOf(p).account, GLOBEX, p)
    assert.equal(claudeOf(p).via, 'default', p)
  }
})

test('a worktree kept outside the project resolves by its project folder', () => {
  const r = claudeOf('C:\\Users\\user\\orca\\workspaces\\feature-x', { projectPath: 'C:\\Projects\\acme' })
  assert.equal(r.account, ACME)
  assert.equal(r.via, 'project path')
})

test('providers are optional per project and inherit from broader rules, then the default', () => {
  const c = parseConfig(
    JSON.stringify({
      default: { accounts: { claude: 'c-def', codex: 'system' } },
      rules: [
        { path: 'C:\\P', accounts: { codex: 'x-p' }, env: { gemini: { GEMINI_CLI_HOME: 'C:\\g\\p' } } },
        { path: 'C:\\P\\sub', accounts: { claude: 'c-sub' } },
        { path: 'C:\\Q' } // no provider at all: only defaults
      ]
    })
  )
  const sub = resolveTargets(c, { workspacePath: 'C:\\P\\sub\\x' })
  assert.equal(sub.accounts.claude.account, 'c-sub')
  assert.equal(sub.accounts.codex.account, 'x-p')
  assert.equal(sub.env.gemini.vars.GEMINI_CLI_HOME, 'C:\\g\\p')
  assert.equal(sub.label, 'C:\\P\\sub')
  const q = resolveTargets(c, { workspacePath: 'C:\\Q' })
  assert.deepEqual(Object.fromEntries(Object.entries(q.accounts).map(([k, v]) => [k, v.account])), { claude: 'c-def', codex: 'system' })
  assert.deepEqual(q.env, {})
})

test('the v0.1 "account" form still means Claude', () => {
  const c = parseConfig('{"default":{"account":"system"},"rules":[{"path":"C:\\\\x","account":"abc"}]}')
  assert.equal(resolveTargets(c, { workspacePath: 'C:\\x' }).accounts.claude.account, 'abc')
  assert.equal(resolveTargets(c, { workspacePath: 'C:\\y' }).accounts.claude.account, 'system')
})

test('bad config is refused', () => {
  assert.throws(() => parseConfig('{"rules":[{"path":"C:\\\\x","accounts":{"gemini":"a"}}]}'), /unknown provider/)
  assert.throws(() => parseConfig('{"rules":[{"path":"C:\\\\x","accounts":{"antigravity":"system"}}]}'), /no "system"/)
  assert.throws(() => parseConfig('{"rules":[{"path":"C:\\\\x","env":{"gemini":{"ORCA_X":"1"}}}]}'), /reserved/)
  assert.throws(() => parseConfig('{"rules":[{"accounts":{}}]}'), /path/)
  assert.throws(() => parseConfig('not json'))
})

test('isUnder does not match sibling prefixes', () => {
  assert.equal(isUnder('C:\\Projects\\acme2', 'C:\\Projects\\acme'), false)
  assert.equal(isUnder('C:\\Projects\\acme', 'C:\\Projects\\acme\\'), true)
})

test('workspace ids carry their path', () => {
  assert.equal(pathFromWorkspaceId('aaaa0001::C:\\Projects\\acme::workspace:0001'), 'C:\\Projects\\acme')
  assert.equal(pathFromWorkspaceId('b0a2::C:/Users/user/orca/workspaces/x/11'), 'C:/Users/user/orca/workspaces/x/11')
  assert.equal(pathFromWorkspaceId('opaque-id'), null)
})

test('pointer text maps to an account', () => {
  assert.equal(accountFromPointer(''), 'system')
  assert.equal(accountFromPointer(`C:\\Users\\user\\AppData\\Roaming\\orca\\claude-profiles\\${ACME}\\home`), ACME)
  assert.equal(profileHome('C:\\Users\\user\\AppData\\Roaming\\orca', ACME), `C:\\Users\\user\\AppData\\Roaming\\orca\\claude-profiles\\${ACME}\\home`)
})

test('account lists of every provider shape are normalized', () => {
  assert.equal(readAccountList('claude', { accounts: [{ id: 'a', email: 'e', displayName: 'L', home: 'h' }], activeAccountIdsByRuntime: { host: 'a' } }).active, 'a')
  assert.equal(readAccountList('codex', { accounts: [], activeAccountIdsByRuntime: { host: null } }).active, 'system')
  assert.equal(readAccountList('opencode', { opencode: { accounts: [], activeAccountId: 'o1' }, devin: { accounts: [], activeAccountId: null } }).active, 'o1')
  assert.equal(readAccountList('devin', { opencode: { accounts: [] }, devin: { accounts: [], activeAccountId: null } }).active, 'system')
  assert.equal(readAccountList('antigravity', { accounts: [], selectedAccountId: null }).active, null)
  assert.equal(readAccountList('codex', { accounts: [{ id: 'c', managedHomePath: 'C:\\h' }] }).accounts[0].home, 'C:\\h')
})

test('accounts can be named by id, label or email; shared emails are refused', () => {
  const list = { active: 'system', accounts: [{ id: 'A1', email: 'x@example.com', label: 'Main' }, { id: 'B2', email: 'x@example.com', label: 'Spare' }] }
  assert.equal(findAccount(list, 'claude', 'a1'), 'A1')
  assert.equal(findAccount(list, 'claude', 'spare'), 'B2')
  assert.equal(findAccount(list, 'claude', 'System'), 'system')
  assert.throws(() => findAccount(list, 'claude', 'x@example.com'), /matches 2/)
  assert.throws(() => findAccount(list, 'claude', 'nobody'), /no account/)
  assert.throws(() => findAccount(list, 'antigravity', 'system'), /no "system"/)
})

test('agent ids map to providers', () => {
  assert.equal(providerOfAgent('claude'), 'claude')
  assert.equal(providerOfAgent('agy'), 'antigravity')
  assert.equal(providerOfAgent('gemini'), null)
})

test('spares: Globex and the default have Globex Spare, Acme has none', () => {
  assert.equal(claudeOf('C:\\Projects\\globex\\app').spare, SPARE)
  assert.equal(claudeOf('C:\\Users\\user').spare, SPARE)
  assert.equal(claudeOf('C:\\Projects\\acme\\repo').spare, null)
})

test('spares: a spare goes with its own primary and is validated', () => {
  const c = parseConfig(JSON.stringify({ default: { accounts: { claude: 'P' }, spares: { claude: 'S' } }, rules: [{ path: 'C:\\x', accounts: { claude: 'X' } }] }))
  assert.equal(resolveTargets(c, { workspacePath: 'C:\\x' }).accounts.claude.spare, null) // X has no spare; the default's S is not borrowed
  assert.throws(() => parseConfig(JSON.stringify({ default: { spares: { claude: 'S' } } })), /needs a primary/)
  assert.throws(() => parseConfig(JSON.stringify({ default: { accounts: { claude: 'P' }, spares: { claude: 'p' } } })), /differ/)
  assert.throws(() => parseConfig(JSON.stringify({ default: { accounts: { claude: 'P' }, spares: { gemini: 'S' } } })), /unknown provider/)
  assert.throws(() => parseConfig(JSON.stringify({ limits: { limitPercent: 0 } })), /percent/)
})

const H = 3600
const readingsOf = (series) => ({ version: 1, series: Object.fromEntries(Object.entries(series).map(([k, points]) => [k, { points }])) })
const LIM = config.limits

test('limitStatus: from the last reading of each window; a passed reset counts as ok', () => {
  const now = 1_800_000_000
  const r = readingsOf({
    [`local|claude|${GLOBEX}|session`]: [[now - 2 * H, 40, now + H], [now - 60, 100, now + H]],
    [`local|claude|${GLOBEX}|weekly`]: [[now - 60, 50, now + 50 * H]],
    [`local|claude|${ACME}|session`]: [[now - 2 * H, 100, now - H]],
    'local|claude|default|session': [[now - 60, 92, now + H]]
  })
  const s = limitStatus(r, 'claude', GLOBEX, now * 1000, LIM)
  assert.deepEqual([s.state, s.window, s.pct, s.resetsAt], ['limited', 'session', 100, (now + H) * 1000])
  assert.equal(limitStatus(r, 'claude', ACME, now * 1000, LIM).state, 'ok')
  assert.equal(limitStatus(r, 'claude', 'system', now * 1000, LIM).state, 'near')
  assert.equal(limitStatus(r, 'claude', SPARE, now * 1000, LIM).state, 'unknown')
  assert.equal(limitStatus(null, 'claude', GLOBEX, now * 1000, LIM).state, 'unknown')
})

test('chooseAccount: primary ok, primary limited, reset, no signal, near, both limited, no spare', () => {
  const now = Date.now()
  const ok = { state: 'ok', window: 'session', pct: 6, resetsAt: now + H * 1000 }
  const limited = { state: 'limited', window: 'session', pct: 100, resetsAt: now + H * 1000 }
  const near = { state: 'near', window: 'session', pct: 95, resetsAt: now + H * 1000 }
  const unknown = { state: 'unknown' }
  const c = (primaryStatus, current, spareStatus = unknown) => chooseAccount({ primary: GLOBEX, spare: SPARE, current, primaryStatus, spareStatus, now }).account
  assert.equal(c(ok, SPARE), GLOBEX)
  assert.equal(c(limited, GLOBEX), SPARE)
  assert.equal(c(limited, SPARE), SPARE)
  assert.equal(c(near, SPARE), SPARE)
  assert.equal(c(near, GLOBEX), GLOBEX)
  assert.equal(c(unknown, SPARE), SPARE)
  assert.equal(c(unknown, GLOBEX), GLOBEX)
  assert.equal(c(unknown, ACME), GLOBEX)
  assert.equal(c(limited, SPARE, { ...limited, resetsAt: now + 9 * H * 1000 }), GLOBEX)
  assert.equal(c(limited, GLOBEX, { ...limited, resetsAt: now + H * 100 }), SPARE)
  assert.equal(chooseAccount({ primary: ACME, spare: null, current: SPARE, primaryStatus: limited }).account, ACME)
})

test('the mapping file lives in Orca\'s data folder', () => {
  assert.equal(defaultConfigPath('C:\\Users\\u\\AppData\\Roaming\\orca\\'), 'C:\\Users\\u\\AppData\\Roaming\\orca\\ai-account-by-project.json')
  assert.equal(defaultConfigPath('/home/u/.config/orca'), '/home/u/.config/orca/ai-account-by-project.json')
})

test('limitStatus: a reading without a reset time stops counting once it is older than its window', () => {
  const now = 1_800_000_000
  const r = (ageH) => readingsOf({ [`local|claude|${GLOBEX}|session`]: [[now - ageH * H, 100, null]] })
  assert.equal(limitStatus(r(1), 'claude', GLOBEX, now * 1000, LIM).state, 'limited')
  assert.equal(limitStatus(r(6), 'claude', GLOBEX, now * 1000, LIM).state, 'unknown')
})

test('profile homes use the data folder\'s own separator', () => {
  assert.equal(profileHome('C:\\data\\orca\\', 'abc'), 'C:\\data\\orca\\claude-profiles\\abc\\home')
  assert.equal(profileHome('/Users/u/Library/Application Support/orca', 'abc'), '/Users/u/Library/Application Support/orca/claude-profiles/abc/home')
})

test('parseConfig: "stay on the spare until below" is never read as higher than "move to the spare at"', () => {
  const keep = (limits) => parseConfig(JSON.stringify({ limits })).limits.keepSparePercent
  assert.deepEqual([keep({ limitPercent: 80 }), keep({ limitPercent: 80, keepSparePercent: 95 }), keep({ limitPercent: 95, keepSparePercent: 70 }), keep({})], [80, 80, 70, 90])
})

test('accountWindows: each window with a reading; one that has reset is at 0% and says so', () => {
  const now = 1_800_000_000
  const r = readingsOf({
    [`local|claude|${GLOBEX}|session`]: [[now - 60, 100, now + H]],
    [`local|claude|${GLOBEX}|weekly`]: [[now - 60, 92, now + 50 * H]],
    [`local|claude|${ACME}|session`]: [[now - 2 * H, 80, now - H]],
    [`local|claude|${ACME}|weekly`]: [[now - 200 * H, 30, null]],
    'local|claude|default|session': [[now - 60, 12, null]]
  })
  const of = (id) => accountWindows(r, 'claude', id, now * 1000, LIM)
  assert.deepEqual(of(GLOBEX), [
    { window: 'session', pct: 100, resetsAt: (now + H) * 1000, at: (now - 60) * 1000, state: 'limited', hasReset: false },
    { window: 'weekly', pct: 92, resetsAt: (now + 50 * H) * 1000, at: (now - 60) * 1000, state: 'near', hasReset: false }
  ])
  // The session has reset since it was read; the week's reading has no reset time and is too old to count.
  assert.deepEqual(of(ACME), [{ window: 'session', pct: 0, resetsAt: null, at: (now - 2 * H) * 1000, state: 'ok', hasReset: true }])
  assert.deepEqual(of('system').map((w) => [w.window, w.pct, w.resetsAt, w.state]), [['session', 12, null, 'ok']])
  assert.deepEqual(of(SPARE), [])
  assert.deepEqual(accountWindows(null, 'claude', GLOBEX, now * 1000, LIM), [])
})

test('limitForecast: the recent rise carried forward to the limit', () => {
  const now = 1_800_000_000
  const reset = now + 3 * H
  const f = (series, at = now, id = GLOBEX) => limitForecast(readingsOf(series), 'claude', id, at * 1000, LIM)
  const session = `local|claude|${GLOBEX}|session`
  // 40% to 70% in 30 minutes is 1% a minute: 100% in another 30 minutes.
  const rising = [[now - 1800, 40, reset], [now - 900, 55, reset], [now, 70, reset]]
  assert.deepEqual(f({ [session]: rising }), { window: 'session', limitAt: (now + 1800) * 1000 })
  // Twenty quiet minutes later the same readings still say the same time.
  assert.deepEqual(f({ [session]: rising }, now + 1200), { window: 'session', limitAt: (now + 1800) * 1000 })
  // Readings of the window before this one are not part of the rise.
  const fresh = [[now - 1800, 95, now - 1000], [now - 900, 2, now + 4.5 * H], [now - 300, 14, now + 4.5 * H], [now, 20, now + 4.5 * H]]
  assert.deepEqual(f({ [session]: fresh }), { window: 'session', limitAt: (now + 4000) * 1000 })
  // The window that gets there first is the one named.
  const week = [[now - 8 * H, 80, now + 90 * H], [now - 4 * H, 90, now + 90 * H], [now - 600, 99, now + 90 * H]]
  const both = f({ [session]: rising, [`local|claude|${GLOBEX}|weekly`]: week })
  assert.equal(both.window, 'weekly')
  assert.ok(both.limitAt > now * 1000 && both.limitAt < (now + 1800) * 1000)
  // A lower limit is reached sooner; System default reads Orca's "default" series.
  assert.deepEqual(limitForecast(readingsOf({ [session]: rising }), 'claude', GLOBEX, now * 1000, { ...LIM, limitPercent: 85 }), { window: 'session', limitAt: (now + 900) * 1000 })
  assert.deepEqual(f({ 'local|claude|default|session': rising }, now, 'system'), { window: 'session', limitAt: (now + 1800) * 1000 })
})

test('limitForecast: nothing to say when idle, flat, thin, limited already, or the window resets first', () => {
  const now = 1_800_000_000
  const reset = now + 3 * H
  const f = (points, at = now) => limitForecast(readingsOf({ [`local|claude|${GLOBEX}|session`]: points }), 'claude', GLOBEX, at * 1000, LIM)
  const rising = [[now - 1800, 40, reset], [now - 900, 55, reset], [now, 70, reset]]
  assert.equal(f(rising, now + 2400), null) // last read 40 minutes ago: the account is not in use
  // The time it gave has passed with no newer reading: the account stopped, so the rate is gone.
  assert.equal(f([[now - 1800, 10, reset], [now - 900, 55, reset], [now, 99, reset]], now + 600), null)
  assert.equal(f([[now - 1800, 70, reset], [now - 900, 70, reset], [now, 70, reset]]), null)
  assert.equal(f([[now - 1800, 80, reset], [now - 900, 75, reset], [now, 70, reset]]), null)
  assert.equal(f([[now - 1800, 40, reset], [now, 70, reset]]), null)
  assert.equal(f([[now - 300, 40, reset], [now - 150, 55, reset], [now, 70, reset]]), null) // five minutes is too short to carry forward
  assert.equal(f([[now - 1800, 40, reset], [now - 900, 70, reset], [now, 100, reset]]), null)
  assert.equal(f(rising.map(([at, pct]) => [at, pct, now + 600])), null) // resets in ten minutes, before it would get there
  assert.equal(f(rising.map(([at, pct]) => [at, pct, null])), null)
  assert.equal(limitForecast(null, 'claude', GLOBEX, now * 1000, LIM), null)
})

test('own plugin key: the one copy Orca lists, whoever published it', () => {
  const panels = [{ id: 'accounts', title: 'AI account' }]
  const other = { pluginKey: 'someone.other-plugin', version: '1.0.0', status: 'running', panels }
  for (const key of ['local.ai-account-by-project', 'acme.ai-account-by-project', 'ai-account-by-project']) {
    const list = [other, { pluginKey: key, version: '0.6.0', status: 'running', panels }]
    assert.equal(pickPluginKey(list, 'ai-account-by-project', { panel: 'accounts' }), key)
  }
  assert.equal(pickPluginKey([other], 'ai-account-by-project', { panel: 'accounts' }), null)
  assert.equal(pickPluginKey([{ pluginKey: 'x.my-ai-account-by-project', panels }], 'ai-account-by-project'), null, 'a longer id is another plugin')
  assert.equal(pickPluginKey([{ pluginKey: 'local.ai-account-by-project', panels: [] }], 'ai-account-by-project', { panel: 'accounts' }), null, 'no such panel')
  for (const bad of [null, undefined, {}, 'text', [null, 7, {}]]) assert.equal(pickPluginKey(bad, 'ai-account-by-project'), null)
  assert.equal(pickPluginKey([other], ''), null)
})

test('own plugin key with two copies loaded: this folder, then a live one, then this version', () => {
  const panels = [{ id: 'accounts' }]
  const installed = { pluginKey: 'acme.ai-account-by-project', version: '0.5.0', status: 'running', panels, source: { kind: 'git', reference: 'https://example.com/repo' } }
  const dev = { pluginKey: 'local.ai-account-by-project', version: '0.6.0', status: 'idle', panels, source: { kind: 'local-path', reference: 'C:\\Work\\plugin' } }
  const id = 'ai-account-by-project'
  assert.equal(pickPluginKey([installed, dev], id, { dir: 'c:/work/plugin/', version: '0.5.0' }), dev.pluginKey, 'folder beats version')
  assert.equal(pickPluginKey([installed, dev], id, { dir: 'C:\\Elsewhere', version: '0.6.0' }), dev.pluginKey, 'both live: version decides')
  assert.equal(pickPluginKey([{ ...installed, status: 'disabled' }, dev], id, { version: '0.5.0' }), dev.pluginKey, 'a live copy beats a matching version')
  assert.equal(pickPluginKey([installed, dev], id), installed.pluginKey, 'nothing to tell them apart: the first')
})

test('modelsWithReadings: model windows of one account only, never session or weekly', async () => {
  const { modelsWithReadings } = await import('../src/core.mjs')
  const id = '11111111-1111-4111-8111-111111111111'
  const readings = {
    series: {
      [`local|claude|${id}|session`]: { points: [[1, 2, 3]] },
      [`local|claude|${id}|weekly`]: { points: [[1, 2, 3]] },
      [`local|claude|${id}|fableWeekly`]: { points: [[1, 2, 3]] },
      [`local|claude|${id}|opusWeekly`]: { points: [] },
      [`local|claude|other|sonnetWeekly`]: { points: [[1, 2, 3]] },
      [`local|claude|default|fableWeekly`]: { points: [[1, 2, 3]] }
    }
  }
  assert.deepEqual(modelsWithReadings(readings, 'claude', id), ['Fable'])
  assert.deepEqual(modelsWithReadings(readings, 'claude', 'system'), ['Fable'])
  assert.deepEqual(modelsWithReadings(readings, 'codex', id), [])
  assert.deepEqual(modelsWithReadings(null, 'claude', id), [])
})
