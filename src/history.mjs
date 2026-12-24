// The switch history file beside the mapping: `switches`, newest first, and `seen`, the account of
// each provider as the plugin last saw it, so that a change made in Orca (its account menu, or its
// own switching at a usage limit) shows up next to the plugin's own switches.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { sameAccount } from './core.mjs'
import { accountLabel } from './mapping.mjs'

/**
 * deps: {
 *   path: string, kept: number, dryRun: boolean
 *   current(provider): Promise<account>       the account selected now
 *   listsFor(providers): Promise<{ [provider]: list }>   for the names
 *   changed(), redraw()                       tell the panel; draw the status bar item again
 *   log(msg), logOnce(msg)
 * }
 */
export function createHistory(deps) {
  const { path, dryRun } = deps

  function readFile() {
    try {
      const file = JSON.parse(readFileSync(path, 'utf8'))
      const seen = file?.seen && typeof file.seen === 'object' && !Array.isArray(file.seen) ? file.seen : {}
      return { seen: { ...seen }, switches: Array.isArray(file?.switches) ? file.switches : [] }
    } catch {
      return { seen: {}, switches: [] }
    }
  }

  function writeFile(file) {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, seen: file.seen, switches: file.switches.slice(0, deps.kept) }, null, 2) + '\n')
    renameSync(tmp, path)
  }

  const outsideEntry = (provider, from, to, at, list) => ({
    at,
    provider,
    from,
    fromLabel: accountLabel(list, from),
    to,
    toLabel: accountLabel(list, to),
    where: null,
    label: null,
    cause: 'outside',
    choice: null,
    reason: null
  })

  // The switch of each provider this plugin has started and not yet saved: that change is its own,
  // not one made in Orca. One mark per switch, because the next one can start while the last is
  // still being saved (Orca's CLI may take seconds), and saving that one must not unmark it.
  const own = new Map()

  /** Call before selecting; pass the mark to `cancel` if Orca refuses. */
  function begin(provider) {
    const mark = {}
    own.set(provider, mark)
    return mark
  }

  function cancel(provider, mark) {
    if (own.get(provider) === mark) own.delete(provider)
  }

  let turn = Promise.resolve()

  /** Adds one switch, one write at a time, and tells the panel. Call it as soon as the switch is made. */
  function record(ev) {
    const mark = own.get(ev.provider)
    turn = turn
      .then(async () => {
        const lists = await deps.listsFor([ev.provider])
        const file = readFile()
        const earlier = []
        if (!dryRun) {
          // A dry run selects nothing, so it leaves what was seen alone.
          const before = file.seen[ev.provider]
          if (before && ev.from && !sameAccount(before, ev.from)) earlier.push(outsideEntry(ev.provider, before, ev.from, ev.at - 1, lists[ev.provider]))
          file.seen[ev.provider] = ev.to
          cancel(ev.provider, mark)
        }
        const entry = {
          at: ev.at,
          provider: ev.provider,
          from: ev.from ?? null,
          fromLabel: ev.from ? accountLabel(lists[ev.provider], ev.from) : null,
          to: ev.to,
          toLabel: accountLabel(lists[ev.provider], ev.to),
          where: ev.where ?? null,
          label: ev.label ?? null,
          cause: ev.cause ?? null,
          choice: ev.choice ?? null,
          reason: ev.reason ?? null,
          ...(dryRun ? { dryRun: true } : {})
        }
        writeFile({ seen: file.seen, switches: [entry, ...earlier, ...file.switches] })
        deps.changed()
      })
      .catch((e) => deps.logOnce(`switch history not saved: ${e?.message ?? e}`))
    return turn
  }

  /**
   * Compares a provider's account with the one last seen and keeps a change made in Orca. The
   * first look only notes the account. Runs in turn with `record`, so it never takes the plugin's
   * own switch for one made in Orca.
   */
  function noticeOutside(provider) {
    if (dryRun && provider !== 'claude') return turn // a dry run lists no accounts
    turn = turn
      .then(async () => {
        if (own.has(provider)) return
        const now = await deps.current(provider).catch(() => null)
        if (typeof now !== 'string' || now === '') return
        const file = readFile()
        const before = file.seen[provider]
        if (before && sameAccount(before, now)) return
        const lists = before ? await deps.listsFor([provider]) : {}
        if (own.has(provider)) return // a switch of our own began meanwhile, and `record` compares too
        file.seen[provider] = now
        if (before) {
          file.switches.unshift(outsideEntry(provider, before, now, Date.now(), lists[provider]))
          deps.log(`${provider}: account changed in Orca, from ${before} to ${now}`)
        }
        writeFile(file)
        if (before) {
          deps.changed()
          deps.redraw()
        }
      })
      .catch((e) => deps.logOnce(`account change not noted: ${e?.message ?? e}`))
    return turn
  }

  return { switches: () => readFile().switches, begin, cancel, record, noticeOutside }
}
