// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { emptyState, onSpareState, sampleState } from './samples'
import type { PanelState } from './protocol'

const CLIENT = '33333333-3333-4333-8333-333333333333'
const SPARE = '22222222-2222-4222-8222-222222222222'

/** Stands in for the worker: records each request and answers with `state`. */
function worker(first: PanelState) {
  const box = { state: first, sent: [] as [string, unknown][] }
  const answer = (name: string) => (input: unknown) => (box.sent.push([name, input]), box.state)
  const names = ['state.get', 'mapping.set', 'limits.set', 'enabled.set', 'setting.set', 'sync.now']
  const host = mockHost({ requests: Object.fromEntries(names.map((n) => [n, answer(n)])) })
  return { box, host }
}
const texts = (view: { findAll(q: object): { text: string }[] }) => view.findAll({}).map((t) => t.text).join('\n')
const drawn = (view: { tree(): unknown }) => JSON.stringify(view.tree())
const bars = (view: { findAll(q: object): { label?: string }[] }) => view.findAll({ type: 'Progress' }).map((p) => p.label)
const count = (text: string, part: string) => text.split(part).length - 1

test('shows the focused project, its account and both usage lines', async () => {
  const { box, host } = worker(sampleState)
  const view = await mount(panel, { host })
  assert.deepEqual(box.sent, [['state.get', undefined]])
  assert.ok(drawn(view).includes('"title":"Now: notes"'))
  assert.ok(view.find({ type: 'Badge', text: 'Work' }))
  assert.match(texts(view), /Main account in use(?!:)/)
  // Two bars for the project in focus; All accounts starts closed, and opened adds one bar per
  // usage window of every account.
  assert.deepEqual(bars(view), ['Main (Work): session 72%', 'Spare (Work 2): session 7%'])
  await view.toggle({ type: 'Collapsible', label: 'All accounts' })
  assert.deepEqual(bars(view), ['Main (Work): session 72%', 'Spare (Work 2): session 7%', 'Work: session 72%', 'Work: week 38%', 'Work 2: session 7%', 'Work 2: week 12%'])
  // The project in focus is the one whose accounts are shown: it inherits from Default.
  assert.equal(view.valueOf({ label: 'Project' }), 'c:/projects/notes')
  assert.equal(view.valueOf({ label: 'Claude account' }), '__inherit')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('choosing an account, a spare and a pause each send one request to the worker', async () => {
  const { box, host } = worker(sampleState)
  const view = await mount(panel, { host })
  box.sent.length = 0

  await view.select({ label: 'Claude account' }, CLIENT)
  assert.deepEqual(box.sent.pop(), ['mapping.set', { path: 'C:\\Projects\\notes', label: 'notes', provider: 'claude', account: CLIENT }])

  // Another project: one that has its own account, so a spare can be chosen for it.
  await view.select({ label: 'Project' }, 'c:/projects/client')
  assert.equal(view.valueOf({ label: 'Claude account' }), CLIENT)
  await view.select({ label: 'Claude spare, for when the account is at its usage limit' }, SPARE)
  assert.deepEqual(box.sent.pop(), ['mapping.set', { path: 'C:\\Projects\\client', label: 'client', provider: 'claude', spare: SPARE }])

  await view.select({ label: 'Project' }, 'default')
  await view.select({ label: 'Claude account' }, 'system')
  assert.deepEqual(box.sent.pop(), ['mapping.set', { path: null, provider: 'claude', account: 'system' }])

  await view.toggle({ label: 'Switch accounts by project' })
  assert.deepEqual(box.sent.pop(), ['enabled.set', { enabled: false }])
  await view.press({ text: 'Sync now' })
  assert.deepEqual(box.sent.pop(), ['sync.now', undefined])
  await view.press({ label: 'Refresh' })
  assert.deepEqual(box.sent.pop(), ['state.get', { fresh: true }])
  assert.deepEqual(box.sent, [])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a change made elsewhere reloads the panel; the spare in use is marked', async () => {
  const { box, host } = worker(sampleState)
  const view = await mount(panel, { host })
  box.state = onSpareState
  await view.post('state.changed', {})
  assert.ok(view.find({ type: 'Badge', text: 'Work 2' }))
  assert.match(texts(view), /Spare in use: main account limited(?!:)/)
  assert.ok(drawn(view).includes('At its limit. Resets '))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('no mapping, a paused switcher and a broken file each say so', async () => {
  const none = await mount(panel, { host: worker(emptyState).host })
  assert.ok(none.find({ type: 'Callout', label: 'No mapping yet' }))
  assert.match(texts(none), /No account is set for this project\. Choose one below\./)
  await none.unmount()

  const broken = await mount(panel, { host: worker({ ...sampleState, error: 'line 3: a comma is missing', focus: null }).host })
  assert.ok(broken.find({ type: 'Callout', label: 'The mapping file has an error' }))
  assert.match(texts(broken), /line 3: a comma is missing/)
  await broken.unmount()

  const failing = mockHost({ requests: { 'state.get': () => Promise.reject(hostError('unavailable', 'the worker is not running')) } })
  const failed = await mount(panel, { host: failing })
  assert.ok(failed.find({ type: 'Callout', label: 'The accounts did not load' }))
  assert.match(texts(failed), /the worker is not running/)
  await failed.unmount()
})

test('all accounts: each one with its usage, the one in use, and when the limit comes at this rate', async () => {
  const view = await mount(panel, { host: worker(sampleState).host })
  const all = { type: 'Collapsible', label: 'All accounts' }
  await view.toggle(all)
  const tree = drawn(view)
  assert.ok(tree.includes('"title":"All accounts"'))
  assert.equal(view.findAll({ type: 'Badge', text: 'In use' }).length, 1)
  assert.ok(tree.includes('"Session resets "') && tree.includes('"Week resets "'))
  assert.match(texts(view), /No usage reading yet\. Orca reads usage while an account is in use\./)
  // Said for the main account of the project in focus and in the list of all accounts.
  assert.equal(count(tree, '"At this rate it reaches its limit "'), 2)
  await view.unmount()

  // On the spare: the limited account says when it resets and gives no forecast.
  const spare = await mount(panel, { host: worker(onSpareState).host })
  await spare.toggle(all)
  assert.ok(drawn(spare).includes('"Session is at its limit and resets "'))
  assert.equal(count(drawn(spare), 'At this rate'), 0)
  assert.ok(bars(spare).includes('Work: session 100%'))
  await spare.unmount()

  // A window that has reset, a second provider, and a limit below 100%.
  const codex = { provider: 'codex', name: 'Codex', accounts: [{ id: 'cx', label: 'Team', selected: true, windows: [{ window: 'session', pct: 0, resetsAt: null, at: 1, state: 'ok' as const, hasReset: true }], limitAt: null, limitWindow: null }] }
  const more = await mount(panel, { host: worker({ ...sampleState, limits: { limitPercent: 80, keepSparePercent: 70 }, overview: [...sampleState.overview, codex] }).host })
  await more.toggle(all)
  assert.match(texts(more), /Session has reset since Orca last read it/)
  assert.ok(more.find({ type: 'Heading', text: 'Codex' }))
  assert.equal(count(drawn(more), '"At this rate it reaches 80% "'), 2)
  assert.deepEqual(more.errors, [])
  await more.unmount()
})

test('recent switches: who to whom, where and why; a spare and a dry run are marked', async () => {
  const view = await mount(panel, { host: worker(onSpareState).host })
  assert.ok(drawn(view).includes('"title":"Recent switches","description":"The last 3"'))
  assert.match(texts(view), /Claude: Work to Work 2 \(spare\)/)
  assert.match(texts(view), /Claude: Client to Work \d+m ago/)
  assert.ok(drawn(view).includes('", Default, project in focus"'))
  await view.unmount()

  const dry = { ...sampleState.history[0], fromLabel: null, label: null, dryRun: true }
  const one = await mount(panel, { host: worker({ ...sampleState, history: [dry] }).host })
  assert.ok(drawn(one).includes('"description":"The last one"'))
  assert.match(texts(one), /Claude: none to Work \(dry run\)/)
  assert.ok(drawn(one).includes('", C:\\\\Projects\\\\notes, project in focus"'))
  await one.unmount()

  const none = await mount(panel, { host: worker(emptyState).host })
  assert.ok(drawn(none).includes('"title":"Recent switches","description":"None yet"'))
  assert.match(texts(none), /Nothing has been switched yet\./)
  assert.deepEqual(none.errors, [])
  await none.unmount()
})

test('usage limits: "stay on the spare" offers nothing above "move to the spare"', async () => {
  const { box, host } = worker({ ...sampleState, limits: { limitPercent: 80, keepSparePercent: 70 } })
  const view = await mount(panel, { host })
  const stay = /"label":"Stay on the spare until the account is below","value":"70","options":(\[[^\]]*\])/.exec(drawn(view))
  assert.deepEqual(JSON.parse(stay![1]).map((o: { value: string }) => o.value), ['50', '60', '70', '80'])
  box.sent.length = 0
  await view.toggle({ type: 'Collapsible', label: 'Usage limits and alerts' })
  await view.select({ label: 'Stay on the spare until the account is below' }, '60')
  await view.select({ label: 'Move to the spare when the account reaches' }, '95')
  assert.deepEqual(box.sent, [
    ['limits.set', { keepSparePercent: 60 }],
    ['limits.set', { limitPercent: 95 }]
  ])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
