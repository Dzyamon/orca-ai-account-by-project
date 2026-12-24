import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sendToChat } from './send.mjs'

const WORK = 'acc-work'
const CLIENT = 'acc-client'

/** Orca in memory: the message takes the selected account `startsAfter` ms after it is sent. */
function world(over = {}) {
  const w = { t: 0, active: CLIENT, state: 'done', focus: { id: 'client', path: 'client' }, delivered: [], selects: [], locks: 0, ran: undefined, startsAfter: 2000, events: [], ...over }
  w.at = (ms, fn) => w.events.push({ ms, fn })
  const tick = (ms) => {
    w.t += ms
    for (const e of w.events.filter((x) => x.ms <= w.t)) {
      w.events.splice(w.events.indexOf(e), 1)
      e.fn()
    }
  }
  w.deps = {
    chat: async () => (w.gone ? null : { kind: w.kind ?? 'chat', agent: 'claude', provider: 'claude', state: w.state, path: 'work', title: 'T' }),
    focus: async () => w.focus,
    choose: async (_p, at) => ({ work: WORK, other: WORK, client: CLIENT })[at.path] ?? null,
    selected: async () => w.active,
    select: async (_p, a) => {
      w.selects.push(a)
      if (!w.stuck) w.active = a
    },
    deliver: async (_id, text) => {
      if (w.refuse) throw new Error('refused')
      w.delivered.push(text)
      if (w.startsAfter !== null) w.at(w.t + w.startsAfter, () => (w.ran = w.active))
      return 'req'
    },
    launched: async () => (w.ran === undefined ? undefined : { account: w.ran }),
    lock: async () => {
      w.locks++
      return () => w.locks--
    },
    sleep: async (ms) => tick(ms),
    now: () => w.t,
    log: () => {}
  }
  w.send = (o = {}) => sendToChat(w.deps, { id: 'c', text: 'hi', ...o })
  return w
}

test('a background chat runs on its own account, then the selection goes back', async () => {
  const w = world()
  const r = await w.send()
  assert.deepEqual([r.sent, r.ok, r.ran, r.restored], [true, true, WORK, CLIENT])
  assert.deepEqual(w.selects, [WORK, CLIENT])
  assert.equal(w.locks, 0)
})

test('the right account already selected: nothing is switched', async () => {
  const w = world({ active: WORK })
  const r = await w.send()
  assert.equal(r.ok, true)
  assert.deepEqual(w.selects, [])
})

test('a busy chat is waited for, and nothing is switched while it works', async () => {
  const w = world({ state: 'working' })
  w.at(5000, () => (assert.deepEqual(w.selects, []), (w.state = 'done')))
  assert.equal((await w.send()).ok, true)
})

test('still busy when the wait ends: not sent, nothing switched', async () => {
  for (const state of ['working', 'blocked', 'waiting']) {
    const w = world({ state })
    const r = await w.send({ waitMs: 3000 })
    assert.deepEqual([r.sent, r.reason], [false, 'busy'])
    assert.deepEqual([w.selects, w.delivered, w.locks], [[], [], 0])
  }
})

test('focus moves to a project on the same account during the send: it is kept', async () => {
  const w = world()
  w.at(1000, () => (w.focus = { id: 'other', path: 'other' }))
  const r = await w.send()
  assert.equal(r.restored, null)
  assert.equal(w.active, WORK)
})

test('focus moves and the plugin switches first: reported as the wrong account, left alone', async () => {
  const w = world()
  w.at(1000, () => ((w.focus = { id: 'client-2', path: 'client' }), (w.active = CLIENT))) // before the turn starts at 2000
  const r = await w.send()
  assert.deepEqual([r.sent, r.ok, r.ran], [true, false, CLIENT])
  assert.deepEqual(w.selects, [WORK])
})

test('an account picked by hand comes back while the same project is in focus', async () => {
  const w = world({ active: 'acc-by-hand' })
  await w.send()
  assert.equal(w.active, 'acc-by-hand')
})

test('focus moved just before the send and its switch is still under way: the new project keeps its account', async () => {
  // As on 2026-12-24: the workspace in focus was already the new one, the account still the old one.
  const w = world({ focus: { id: 'other', path: 'other' }, active: CLIENT })
  w.at(8000, () => (w.active = WORK)) // the plugin's own switch lands
  const r = await w.send()
  assert.deepEqual([r.ok, r.restored, w.active], [true, null, WORK])
})

test('focus moves while the account is being put back: the last project in focus wins', async () => {
  const w = world()
  const select = w.deps.select
  w.deps.select = async (p, a) => {
    await select(p, a)
    if (a === CLIENT) w.focus = { id: 'other', path: 'other' }
  }
  await w.send()
  assert.equal(w.active, WORK)
})

test('an account picked by hand during the send is left alone', async () => {
  const w = world()
  w.at(1000, () => (w.active = 'acc-by-hand'))
  await w.send()
  assert.equal(w.active, 'acc-by-hand')
})

test('no answer from Orca in time: sent, not confirmed, put back', async () => {
  const w = world({ startsAfter: null })
  const r = await w.send({ launchMs: 5000 })
  assert.deepEqual([r.sent, r.ok, r.ran, r.restored], [true, false, null, CLIENT])
})

test('a refused send still puts the account and the lock back', async () => {
  const w = world({ refuse: true })
  await assert.rejects(w.send(), /refused/)
  assert.deepEqual([w.active, w.locks], [CLIENT, 0])
})

test('nothing is sent when Orca does not take the selection', async () => {
  const w = world({ stuck: true })
  await assert.rejects(w.send(), /did not select/)
  assert.deepEqual(w.delivered, [])
})

test('dry run, unknown chat, terminal agent and empty message send nothing', async () => {
  const w = world()
  assert.equal((await w.send({ dryRun: true })).wanted, WORK)
  await assert.rejects(world({ gone: true }).send(), /no open chat/)
  await assert.rejects(world({ kind: 'terminal' }).send(), /not a chat/)
  await assert.rejects(w.send({ text: ' ' }), /empty/)
  assert.deepEqual([w.selects, w.delivered], [[], []])
})
