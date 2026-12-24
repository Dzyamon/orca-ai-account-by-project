// The switch history while Orca is slow: the plugin's own switches never read as made in Orca.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHistory } from '../src/history.mjs'

const dir = mkdtempSync(join(tmpdir(), 'ai-account-history-'))
after(() => rmSync(dir, { recursive: true, force: true }))

/** `gate()`: the next account list waits for the function it returns, as a slow Orca CLI would. */
function world(name) {
  const w = { active: 'a', gates: [], logs: [] }
  const list = { active: null, accounts: [] }
  w.gate = () => {
    let open
    w.gates.push(new Promise((r) => (open = r)))
    return open
  }
  w.h = createHistory({
    path: join(dir, `${name}.json`),
    kept: 10,
    dryRun: false,
    current: async () => w.active,
    listsFor: async () => {
      await w.gates.shift()
      return { claude: list }
    },
    changed: () => {},
    redraw: () => {},
    log: (m) => w.logs.push(m),
    logOnce: (m) => w.logs.push(m)
  })
  w.finish = (from, to) => {
    w.active = to
    return w.h.record({ at: Date.now(), provider: 'claude', from, to, cause: 'focus' })
  }
  w.rows = () => w.h.switches().map((s) => `${s.from}>${s.to} ${s.cause}`)
  return w
}
const tick = () => new Promise((r) => setTimeout(r, 5))

test('a second switch that starts while the first is being saved stays the plugin\'s own', async () => {
  const w = world('overlap')
  await w.h.noticeOutside('claude')
  const saveFirst = w.gate()
  w.h.begin('claude')
  w.finish('a', 'b')
  await tick()
  w.h.begin('claude') // the next focus change, while the first switch is still being saved
  saveFirst()
  await tick()
  w.active = 'a' // Orca has switched, its CLI has not returned yet
  await w.h.noticeOutside('claude') // the account file was seen to change
  await w.finish('b', 'a')
  assert.deepEqual(w.rows(), ['b>a focus', 'a>b focus'])
})

test('a switch that starts while a look is under way is not taken for one made in Orca', async () => {
  const w = world('look')
  await w.h.noticeOutside('claude')
  const slow = w.gate()
  w.active = 'b'
  const looking = w.h.noticeOutside('claude')
  await tick()
  w.h.begin('claude')
  slow()
  await looking
  await w.finish('b', 'a')
  // The change to b was made in Orca: the switch itself adds it, once.
  assert.deepEqual(w.rows(), ['b>a focus', 'a>b outside'])
})

test('changes made in Orca are kept, also after a refused switch', async () => {
  const w = world('outside')
  await w.h.noticeOutside('claude')
  w.h.cancel('claude', w.h.begin('claude'))
  w.active = 'b'
  await w.h.noticeOutside('claude')
  await w.h.noticeOutside('claude')
  assert.deepEqual(w.rows(), ['a>b outside'])
})
