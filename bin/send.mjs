// `ops send`: a message to an Orca chat, delivered on the account of the chat's own project.
//
// An Orca chat takes the globally selected account when its next turn starts, so a message sent
// to a chat in the background would run on the account of the project in focus. This selects the
// chat's account, sends, waits until Orca has recorded which account took the message, and then
// puts the selection back. Orca is passed in, so tests run without it.
import { sameAccount } from '../src/core.mjs'

const BUSY = new Set(['working', 'blocked', 'waiting'])

/**
 * deps: {
 *   chat(id): { kind, agent, provider, state, path, title } | null
 *   focus(): { id, path, projectPath } | null       the workspace in focus
 *   choose(provider, place): account | null         the account the mapping gives that place now
 *   selected(provider): account | null              read fresh from Orca
 *   select(provider, account)
 *   deliver(id, text): message id | null
 *   launched(id, messageId): undefined | { account }
 *                                                   undefined until the message has been taken
 *   lock(): release()                               one send at a time
 *   sleep(ms), now(), log(line)
 * }
 * Returns { sent, reason?, provider, wanted, ran, ok, restored }: `ran` is null when Orca did not
 * say in time which account took the message; `ok` is true only when it ran on the wanted one.
 */
export async function sendToChat(deps, { id, text, waitMs = 60_000, launchMs = 30_000, settleMs = 15_000, pollMs = 1000, dryRun = false }) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error('the message is empty')
  const look = async () => {
    const c = await deps.chat(id)
    if (!c) throw new Error(`no open chat has the id ${id}`)
    if (c.kind !== 'chat') throw new Error(`${id} is a ${c.kind}, not a chat: terminal agents keep the account they started with`)
    return c
  }
  const chat = await look()
  const { provider } = chat
  const wanted = provider ? await deps.choose(provider, chat) : null
  const out = { sent: false, chat: id, title: chat.title ?? null, provider, wanted, ran: null, ok: false, restored: null }

  if (dryRun) {
    const now = provider ? await deps.selected(provider) : null
    return { ...out, reason: 'dry run', selected: now, busy: BUSY.has(chat.state) }
  }
  if (!wanted) {
    // Nothing is mapped for this chat, so there is no account to protect.
    await deps.deliver(id, text)
    return { ...out, sent: true, ok: true, reason: 'no account is mapped for this chat' }
  }

  // A busy chat queues the message and picks its account only when that later turn starts.
  const idle = async (until) => {
    for (;;) {
      if (!BUSY.has((await look()).state)) return true
      if (deps.now() >= until) return false
      await deps.sleep(pollMs)
    }
  }
  const until = deps.now() + waitMs
  if (!(await idle(until))) return { ...out, reason: 'busy' }

  const release = await deps.lock()
  let before = null
  let focusBefore = null
  let changed = false
  try {
    if (!(await idle(until))) return { ...out, reason: 'busy' }
    ;({ focus: focusBefore, account: before } = await settled(deps, provider, { settleMs, pollMs }))
    if (!sameAccount(before, wanted)) {
      changed = true // set first: a select that fails half way is put back too
      await deps.select(provider, wanted)
      const now = await deps.selected(provider)
      if (!sameAccount(now, wanted)) throw new Error(`Orca did not select ${wanted} (still ${now}); nothing was sent`)
    }
    const since = deps.now()
    const messageId = await deps.deliver(id, text)
    out.sent = true
    out.messageId = messageId ?? null
    const end = since + launchMs
    for (;;) {
      const got = await deps.launched(id, messageId)
      if (got !== undefined) {
        out.ran = got.account ?? null
        break
      }
      if (deps.now() >= end) break
      await deps.sleep(pollMs)
    }
    out.ok = out.ran !== null && sameAccount(out.ran, wanted)
    return out
  } finally {
    try {
      if (before !== null) out.restored = await putBack(deps, { provider, wanted, before, focusBefore, changed })
    } catch (e) {
      out.restoreError = e?.message ?? String(e)
      deps.log(`could not put the ${provider} account back (${out.restoreError}); focus the project again, or run: ops sync <project path>`)
    } finally {
      await release()
    }
  }
}

/**
 * The project in focus and the account selected for it. Right after a focus change the plugin's
 * own switch may still be under way, and the account read then belongs to the project before. So
 * when the two do not match, look again for a while; still different means picked by hand.
 */
async function settled(deps, provider, { settleMs, pollMs }) {
  const end = deps.now() + settleMs
  for (;;) {
    const focus = await deps.focus()
    const account = await deps.selected(provider)
    const mapped = focus ? await deps.choose(provider, focus) : null
    if (!mapped || sameAccount(mapped, account) || deps.now() >= end) return { focus, account }
    await deps.sleep(pollMs)
  }
}

/**
 * Same project still in focus: back to the account selected before, which may be one picked by
 * hand. Another project in focus by now: that project's account. Looks again after each switch,
 * since focus can move while Orca is switching. An account someone else changed is left alone.
 */
async function putBack(deps, { provider, wanted, before, focusBefore, changed }) {
  if (!changed) return null
  let expected = wanted // what this send selected last
  let back = before
  let seen = focusBefore?.id
  let restored = null
  for (let i = 0; i < 4; i++) {
    const focus = await deps.focus()
    if (focus && focus.id !== seen) {
      seen = focus.id
      back = (await deps.choose(provider, focus)) ?? back
    }
    const now = await deps.selected(provider)
    if (sameAccount(now, back) || !sameAccount(now, expected)) break
    await deps.select(provider, back)
    expected = restored = back
  }
  return restored
}
