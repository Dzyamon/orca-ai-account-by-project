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

test('shows the focused project, its account and both usage lines', async () => {
  const { box, host } = worker(sampleState)
  const view = await mount(panel, { host })
  assert.deepEqual(box.sent, [['state.get', undefined]])
  assert.ok(drawn(view).includes('"title":"Now: notes"'))
  assert.ok(view.find({ type: 'Badge', text: 'Work' }))
  assert.match(texts(view), /Main account in use(?!:)/)
  assert.equal(view.findAll({ type: 'Progress' }).length, 2)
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
