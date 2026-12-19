import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseConfig } from '../src/core.mjs'
import { createSwitcher } from '../src/switcher.mjs'

const ACME = '33333333-3333-4333-8333-333333333333'
const GLOBEX = '11111111-1111-4111-8111-111111111111'
const SPARE = '22222222-2222-4222-8222-222222222222'
const DATA = 'C:\\Users\\user\\AppData\\Roaming\\orca'
const home = (id) => `${DATA}\\claude-profiles\\${id}\\home`
const ACME_WS = 'aaaa0001::C:\\Projects\\acme::workspace:0001'
const GLOBEX_WS = 'aaaa0002::C:\\Projects\\globex'
const config = parseConfig(readFileSync(new URL('./fixture-orca-data/ai-account-by-project.json', import.meta.url), 'utf8'))
// All providers, Globex on System default, a Gemini home for acme.
const multi = parseConfig(
  JSON.stringify({
    default: { accounts: { claude: 'system', codex: 'system' } },
    rules: [
      {
        path: 'C:\\Projects\\acme',
        accounts: { claude: ACME, codex: 'cx-acme', opencode: 'oc-acme', antigravity: 'agy-acme' },
        env: { gemini: { GEMINI_CLI_HOME: 'C:\\Users\\user\\gemini-acme' } }
      }
    ]
  })
)

function fake({ claude = home(GLOBEX), others = {}, focus = null, cfg = config, readings = null, now = Date.now(), onSync = undefined, onSwitch = undefined } = {}) {
  const state = { claude, active: { codex: 'system', opencode: 'system', devin: 'system', antigravity: null, ...others }, selects: [], lists: 0 }
  const timers = []
  const sw = createSwitcher({
    orcaDataDir: DATA,
    userHome: 'C:\\Users\\user',
    readConfig: () => cfg,
    readReadings: () => (typeof readings === 'function' ? readings() : readings),
    now: () => (typeof now === 'function' ? now() : now),
    readClaudePointer: () => state.claude,
    listAccounts: async (p) => {
      state.lists++
      return { active: state.active[p], accounts: p === 'codex' ? [{ id: 'cx-acme', home: 'C:\\codex-homes\\client' }] : [] }
    },
    selectAccount: async (p, id) => {
      state.selects.push(`${p}=${id}`)
      if (p === 'claude') state.claude = id === 'system' ? '' : home(id)
      else state.active[p] = id
    },
    homeExists: () => true,
    log: () => {},
    onSync,
    onSwitch,
    host: {
      call: async (method) => {
        if (method === 'workspace.readContext') return focus ? { workspaceId: focus, branch: '', displayName: '', terminals: [] } : null
        if (method === 'project.list') return { projects: [], truncated: false }
        if (method === 'workspace.list') return { workspaces: [], truncated: false }
        throw new Error(method)
      }
    },
    setTimeout: (fn) => (timers.push(fn), timers.length),
    clearTimeout: () => {}
  })
  const tick = () => new Promise((r) => setImmediate(r))
  const flush = async () => {
    for (let i = 0; i < 5; i++) {
      while (timers.length) await timers.shift()()
      await tick()
      await sw.idle()
    }
  }
  return { sw, state, flush }
}

const next = (e) => e
const launch = (agent, workspaceId) => ({ agent, workspaceId, workspaceKind: 'folder', command: agent, env: {} })
const focusOn = (sw, id) => sw.onWorkspaceChanged({ context: { workspaceId: id, branch: '', displayName: '', terminals: [] } })

test('focus: acme selects Acme, globex goes back to Globex Main', async () => {
  const { sw, state, flush } = fake()
  focusOn(sw, ACME_WS)
  await flush()
  focusOn(sw, GLOBEX_WS)
  await flush()
  assert.deepEqual(state.selects, [`claude=${ACME}`, `claude=${GLOBEX}`])
})

test('focus: no switch when it already matches, and terminal-only changes are ignored', async () => {
  const { sw, state, flush } = fake()
  focusOn(sw, GLOBEX_WS)
  await flush()
  sw.onWorkspaceChanged({ context: { workspaceId: GLOBEX_WS, branch: '', displayName: '', terminals: [{ id: 't' }] } })
  await flush()
  assert.deepEqual(state.selects, [])
})

test('focus: every provider a project names is switched; unnamed ones are left alone', async () => {
  const { sw, state, flush } = fake({ cfg: multi, claude: '' })
  focusOn(sw, ACME_WS)
  await flush()
  assert.deepEqual(state.selects.sort(), [`antigravity=agy-acme`, `claude=${ACME}`, `codex=cx-acme`, `opencode=oc-acme`])
  focusOn(sw, GLOBEX_WS)
  await flush()
  // default names claude and codex only: opencode and antigravity stay on the acme accounts
  assert.deepEqual(state.selects.slice(4).sort(), ['claude=system', 'codex=system'])
})

test('launch: Claude in acme gets CLAUDE_CONFIG_DIR without touching the global selection', async () => {
  const { sw, state } = fake()
  const out = await sw.onLaunch(launch('claude', ACME_WS), next)
  assert.equal(out.env.CLAUDE_CONFIG_DIR, home(ACME))
  assert.deepEqual(state.selects, [])
})

test('launch: Claude in globex while Acme is selected gets the Globex Main home', async () => {
  const { sw, state } = fake({ claude: home(ACME), focus: ACME_WS })
  const out = await sw.onLaunch(launch('claude', GLOBEX_WS), next)
  assert.equal(out.env.CLAUDE_CONFIG_DIR, home(GLOBEX))
  assert.deepEqual(state.selects, [])
})

test('launch: a Claude System default target switches to system, then follows focus again', async () => {
  const { sw, state, flush } = fake({ claude: home(ACME), focus: ACME_WS, cfg: multi })
  assert.equal(await sw.onLaunch(launch('claude', GLOBEX_WS), next), undefined)
  assert.deepEqual(state.selects, ['claude=system'])
  await flush()
  assert.ok(state.selects.includes(`claude=${ACME}`))
})

test('launch: Codex gets CODEX_HOME (managed home, or ~/.codex for system)', async () => {
  const { sw } = fake({ cfg: multi })
  assert.equal((await sw.onLaunch(launch('codex', ACME_WS), next)).env.CODEX_HOME, 'C:\\codex-homes\\client')
  assert.equal((await sw.onLaunch(launch('codex', GLOBEX_WS), next)).env.CODEX_HOME, 'C:\\Users\\user\\.codex')
})

test('launch: OpenCode and Antigravity are selected before the pane starts', async () => {
  const { sw, state } = fake({ cfg: multi })
  assert.equal(await sw.onLaunch(launch('opencode', ACME_WS), next), undefined)
  assert.equal(await sw.onLaunch(launch('agy', ACME_WS), next), undefined)
  assert.deepEqual(state.selects, ['opencode=oc-acme', 'antigravity=agy-acme'])
})

test('launch: Gemini gets its per-project env (GEMINI_CLI_HOME); other projects are unchanged', async () => {
  const { sw } = fake({ cfg: multi })
  assert.equal((await sw.onLaunch(launch('gemini', ACME_WS), next)).env.GEMINI_CLI_HOME, 'C:\\Users\\user\\gemini-acme')
  assert.equal(await sw.onLaunch(launch('gemini', GLOBEX_WS), next), undefined)
})

test('disabled config and launches without a workspace are left alone', async () => {
  const off = fake({ cfg: { ...config, enabled: false } })
  assert.equal(await off.sw.onLaunch(launch('claude', ACME_WS), next), undefined)
  const { sw } = fake()
  assert.equal(await sw.onLaunch({ ...launch('claude', null) }, next), undefined)
})

const NOW = 1_800_000_000_000
const sec = (ms) => Math.floor(ms / 1000)
const usageOf = (id, pct, resetsAtMs, readAtMs = NOW - 60000) => ({ version: 1, series: { [`local|claude|${id}|session`]: { points: [[sec(readAtMs), pct, sec(resetsAtMs)]] } } })
const merge = (...rs) => ({ version: 1, series: Object.assign({}, ...rs.map((r) => r.series)) })

test('spare: primary ok -> Globex Main, even when the spare was selected', async () => {
  const { sw, state, flush } = fake({ claude: home(SPARE), now: NOW, readings: usageOf(GLOBEX, 6, NOW + 3600e3) })
  focusOn(sw, GLOBEX_WS)
  await flush()
  assert.deepEqual(state.selects, [`claude=${GLOBEX}`])
})

test('spare: primary limited -> Globex Spare, and focus does not flip it back', async () => {
  const { sw, state, flush } = fake({ claude: home(GLOBEX), now: NOW, readings: usageOf(GLOBEX, 100, NOW + 3600e3) })
  focusOn(sw, GLOBEX_WS)
  await flush()
  focusOn(sw, 'x::C:\\Users\\user')
  await flush()
  focusOn(sw, GLOBEX_WS)
  await flush()
  assert.deepEqual(state.selects, [`claude=${SPARE}`])
  assert.equal(state.claude, home(SPARE))
})

test('spare: primary window reset -> back to Globex Main', async () => {
  const { sw, state, flush } = fake({ claude: home(SPARE), now: NOW + 3601e3, readings: usageOf(GLOBEX, 100, NOW + 3600e3) })
  focusOn(sw, GLOBEX_WS)
  await flush()
  assert.deepEqual(state.selects, [`claude=${GLOBEX}`])
})

test('spare: no usage signal -> keep whichever of primary/spare is selected', async () => {
  for (const [current, selects] of [[SPARE, []], [GLOBEX, []], [ACME, [`claude=${GLOBEX}`]]]) {
    const { sw, state, flush } = fake({ claude: home(current), now: NOW, readings: null })
    focusOn(sw, GLOBEX_WS)
    await flush()
    assert.deepEqual(state.selects, selects, current)
  }
})

test('spare: terminal launch in globex while the primary is limited gets the spare home', async () => {
  const { sw, state } = fake({ claude: home(GLOBEX), now: NOW, readings: usageOf(GLOBEX, 100, NOW + 3600e3) })
  const e = await sw.onLaunch(launch('claude', GLOBEX_WS), next)
  assert.equal(e.env.CLAUDE_CONFIG_DIR, home(SPARE))
  assert.deepEqual(state.selects, [])
})

test('spare: Acme has no spare and stays on Acme even when limited', async () => {
  const readings = merge(usageOf(ACME, 100, NOW + 3600e3), usageOf(GLOBEX, 100, NOW + 3600e3))
  const { sw, state, flush } = fake({ claude: home(SPARE), now: NOW, readings })
  focusOn(sw, ACME_WS)
  await flush()
  assert.deepEqual(state.selects, [`claude=${ACME}`])
  const e = await sw.onLaunch(launch('claude', ACME_WS), next)
  assert.equal(e.env.CLAUDE_CONFIG_DIR, home(ACME))
})

test('launch: a slow account lookup does not hold the launch; per-agent env still applies', async () => {
  const cfg = parseConfig(JSON.stringify({ default: { accounts: { opencode: 'oc-main' }, spares: { opencode: 'oc-spare' }, env: { opencode: { FOO: 'bar' } } } }))
  const timers = []
  const logs = []
  const sw = createSwitcher({
    orcaDataDir: DATA,
    userHome: 'C:\\Users\\user',
    readConfig: () => cfg,
    readClaudePointer: () => null,
    readReadings: () => null,
    listAccounts: () => new Promise(() => {}), // the orca CLI never answers
    selectAccount: async () => assert.fail('must not select'),
    homeExists: () => true,
    log: (m) => logs.push(m),
    host: { call: async (m) => (m === 'project.list' ? { projects: [] } : m === 'workspace.list' ? { workspaces: [] } : null) },
    setTimeout: (fn) => (timers.push(fn), timers.length),
    clearTimeout: () => {}
  })
  const pending = sw.onLaunch(launch('opencode', GLOBEX_WS), next)
  for (let i = 0; i < 20 && timers.length === 0; i++) await new Promise((r) => setImmediate(r))
  timers.shift()() // the hook budget runs out
  const e = await pending
  assert.equal(e.env.FOO, 'bar')
  assert.ok(logs.some((l) => /not ready/.test(l)))
})

test('inspect: what a sync would choose, with usage, and nothing is selected', async () => {
  const { sw, state } = fake({ claude: home(ACME), readings: usageOf(GLOBEX, 100, NOW + 3_600_000), now: NOW })
  const view = await sw.inspect(GLOBEX_WS)
  assert.equal(view.workspacePath, 'C:\\Projects\\globex')
  const [r] = view.results
  assert.deepEqual([r.provider, r.choice, r.account, r.primary, r.spare], ['claude', 'spare', SPARE, GLOBEX, SPARE])
  assert.equal(r.usage.primary.state, 'limited')
  assert.deepEqual(state.selects, [])
  assert.equal(await sw.inspect('nonsense'), null)
})

test('syncToWorkspace: says what it switched and what was selected before, and reports it once', async () => {
  const seen = []
  const { sw, state } = fake({ claude: home(ACME), onSync: (view, why) => seen.push([why, view.results.map((r) => [r.account, r.switched, r.was, r.failed])]) })
  const view = await sw.syncToWorkspace(GLOBEX_WS, 'test')
  assert.deepEqual(state.selects, [`claude=${GLOBEX}`])
  assert.deepEqual([view.results[0].switched, view.results[0].was, view.results[0].failed], [true, ACME, false])
  await sw.syncToWorkspace(GLOBEX_WS, 'again')
  assert.deepEqual(seen, [
    ['test', [[GLOBEX, true, ACME, false]]],
    ['again', [[GLOBEX, false, GLOBEX, false]]]
  ])
})

test('onSwitch: each real switch is reported with where, why and which account; a no-op is not', async () => {
  const seen = []
  const { sw } = fake({ claude: home(ACME), now: NOW, onSwitch: (ev) => seen.push(ev) })
  await sw.syncToWorkspace(GLOBEX_WS, 'focus')
  await sw.syncToWorkspace(GLOBEX_WS, 'focus')
  assert.deepEqual(seen, [
    { at: NOW, provider: 'claude', from: ACME, to: GLOBEX, cause: 'focus', where: 'C:\\Projects\\globex', label: seen[0].label, choice: 'primary', reason: seen[0].reason }
  ])
  assert.equal(typeof seen[0].label, 'string')
  assert.match(seen[0].reason, /no usage reading|primary/)
})

test('onSwitch: a move to the spare says so, with the reading that caused it', async () => {
  const seen = []
  const { sw } = fake({ claude: home(GLOBEX), now: NOW, readings: usageOf(GLOBEX, 100, NOW + 3600e3), onSwitch: (ev) => seen.push(ev) })
  await sw.syncToWorkspace(GLOBEX_WS, 'usage')
  assert.equal(seen.length, 1)
  assert.deepEqual([seen[0].from, seen[0].to, seen[0].choice, seen[0].cause], [GLOBEX, SPARE, 'spare', 'usage'])
  assert.match(seen[0].reason, /session 100%/)
})

test('onSwitch: a project without a spare has no reason line, and a launch that selects is reported as a launch', async () => {
  const seen = []
  const { sw } = fake({ cfg: multi, now: NOW, onSwitch: (ev) => seen.push(ev) })
  await sw.onLaunch(launch('opencode', ACME_WS), next)
  assert.deepEqual(seen, [{ at: NOW, provider: 'opencode', from: 'system', to: 'oc-acme', cause: 'launch', where: 'C:\\Projects\\acme', label: seen[0].label, choice: 'primary', reason: null }])
})

test('onSwitch: a listener that throws does not undo or fail the switch', async () => {
  const { sw, state } = fake({ claude: home(ACME), onSwitch: () => { throw new Error('disk full') } })
  const view = await sw.syncToWorkspace(GLOBEX_WS, 'focus')
  assert.deepEqual(state.selects, [`claude=${GLOBEX}`])
  assert.deepEqual([view.results[0].switched, view.results[0].failed], [true, false])
})

test('inspect: a steady rise is carried forward to the limit; an idle account has no forecast', async () => {
  const pts = [[NOW - 30 * 60e3, 40], [NOW - 15 * 60e3, 55], [NOW - 60e3, 69]].map(([at, pct]) => [sec(at), pct, sec(NOW + 3 * 3600e3)])
  const readings = { version: 1, series: { [`local|claude|${GLOBEX}|session`]: { points: pts } } }
  const { sw } = fake({ now: NOW, readings })
  const [r] = (await sw.inspect(GLOBEX_WS)).results
  assert.deepEqual(r.usage.primary.forecast, { window: 'session', limitAt: NOW + 30 * 60e3 })
  assert.equal(r.usage.spare.forecast, null)
  const idle = fake({ now: NOW, readings: usageOf(GLOBEX, 40, NOW + 3600e3) })
  assert.equal((await idle.sw.inspect(GLOBEX_WS)).results[0].usage.primary.forecast, null)
})

test('usage while in focus: the main account reaching its limit moves to the spare at once, and back after the reset', async () => {
  let t = NOW
  let readings = usageOf(GLOBEX, 95, NOW + 3600e3)
  const synced = []
  const switched = []
  const { sw, state, flush } = fake({ claude: home(GLOBEX), focus: GLOBEX_WS, now: () => t, readings: () => readings, onSync: (_v, why) => synced.push(why), onSwitch: (s) => switched.push(s) })
  focusOn(sw, GLOBEX_WS)
  await flush()
  assert.deepEqual(state.selects, [])
  // Nothing changed: a check does nothing.
  assert.equal(await sw.checkLimits(), null)
  // Orca's readings show the limit: the spare is selected without a new focus.
  readings = usageOf(GLOBEX, 100, NOW + 3600e3)
  const view = await sw.checkLimits()
  assert.equal(view.results[0].switched, true)
  assert.deepEqual(state.selects, [`claude=${SPARE}`])
  assert.equal(synced.at(-1), 'usage limit')
  assert.equal(await sw.checkLimits(), null)
  // Its window resets: back to the main account on the next check (the minute poll).
  t = NOW + 3601e3
  await sw.checkLimits()
  assert.deepEqual(state.selects, [`claude=${SPARE}`, `claude=${GLOBEX}`])
  assert.equal(synced.at(-1), 'limit reset')
  assert.deepEqual(switched.map((s) => [s.cause, s.choice]), [['usage limit', 'spare'], ['limit reset', 'primary']])
})

test('usage while in focus: a choice made by hand is left alone until the decision changes', async () => {
  let readings = usageOf(GLOBEX, 50, NOW + 3600e3)
  const { sw, state, flush } = fake({ claude: home(GLOBEX), focus: GLOBEX_WS, now: NOW, readings: () => readings })
  focusOn(sw, GLOBEX_WS)
  await flush()
  // The person picks the spare in Orca while the main account is fine: no check undoes it.
  state.claude = home(SPARE)
  readings = usageOf(GLOBEX, 60, NOW + 3600e3)
  assert.equal(await sw.checkLimits(), null)
  assert.deepEqual(state.selects, [])
})

test('usage while in focus: with no earlier decision it only leaves a main account at its limit; off without followFocus', async () => {
  const limited = usageOf(GLOBEX, 100, NOW + 3600e3)
  const a = fake({ claude: home(GLOBEX), focus: GLOBEX_WS, now: NOW, readings: limited })
  await a.sw.checkLimits()
  assert.deepEqual(a.state.selects, [`claude=${SPARE}`])
  const b = fake({ claude: home(SPARE), focus: GLOBEX_WS, now: NOW, readings: usageOf(GLOBEX, 10, NOW + 3600e3) })
  assert.equal(await b.sw.checkLimits(), null)
  assert.deepEqual(b.state.selects, [])
  const c = fake({ claude: home(GLOBEX), focus: GLOBEX_WS, now: NOW, readings: limited, cfg: { ...config, followFocus: false } })
  assert.equal(await c.sw.checkLimits(), null)
  const d = fake({ claude: home(GLOBEX), focus: null, now: NOW, readings: limited })
  assert.equal(await d.sw.checkLimits(), null)
  assert.deepEqual([c.state.selects, d.state.selects], [[], []])
})

test('inspect: models with their own usage reading, per account', async () => {
  const fable = { version: 1, series: { [`local|claude|${GLOBEX}|fableWeekly`]: { points: [[sec(NOW - 60000), 58, sec(NOW + 3600e3)]] } } }
  const { sw } = fake({ claude: home(GLOBEX), now: NOW, readings: merge(usageOf(GLOBEX, 100, NOW + 3600e3), usageOf(SPARE, 20, NOW + 3600e3), fable) })
  const view = await sw.inspect(GLOBEX_WS)
  assert.deepEqual([view.results[0].usage.primary.models, view.results[0].usage.spare.models], [['Fable'], []])
})
