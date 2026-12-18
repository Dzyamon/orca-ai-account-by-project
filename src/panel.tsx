// The "AI account" panel. No build step: Orca strips the types and compiles the JSX when it loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  Heading,
  IconButton,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type { Entry, FocusRow, OverviewAccount, PanelState, ProviderInfo, Switch as SwitchRow, Usage } from './protocol'

const INHERIT = '__inherit'
const NO_SPARE = '__none'
const SYSTEM = 'system'
const REFRESH_MS = 60_000

/** What the worker last reported; null until it answers. */
const state = atom<PanelState | null>(null)
const failure = atom<string | null>(null)
const busy = atom(false)
/** The entry chosen in "Project"; null follows the focused project. */
const picked = atom<string | null>(null)

let latest = 0

/** Runs one request and shows its answer, unless a later request has answered meanwhile. */
async function run(work: () => Promise<PanelState>, quiet = false): Promise<void> {
  const mine = ++latest
  if (!quiet) set(busy, true)
  try {
    const next = await work()
    if (mine === latest) {
      set(state, next)
      set(failure, null)
    }
  } catch (e) {
    if (mine === latest) set(failure, e instanceof Error ? e.message : String(e))
  } finally {
    if (!quiet) set(busy, false)
  }
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

/** Runs once before the first render. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('state.changed', () => void run(() => plugin.request('state.get'), true)))
  void run(() => plugin.request('state.get'))
  // Usage goes on rising while the panel is open: read it again once a minute.
  if (typeof setInterval === 'function') {
    const timer = setInterval(() => void run(() => plugin.request('state.get'), true), REFRESH_MS)
    ;(timer as { unref?: () => void }).unref?.()
    ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
  }
}

/** "At this rate it reaches its limit in 40 minutes", when the recent readings say so. */
function forecastLine(limitAt: number | null, limitPercent: number) {
  if (limitAt === null) return null
  return (
    <Text tone="warning" size="xs">
      {`At this rate it reaches ${limitPercent >= 100 ? 'its limit' : `${limitPercent}%`} `}
      <RelativeTime at={limitAt} />
    </Text>
  )
}

function usageLine(what: string, label: string, usage: Usage | null, limitPercent: number) {
  if (!usage || usage.pct === null) {
    return (
      <Text muted size="xs">
        {`${what} (${label}): no usage reading yet`}
      </Text>
    )
  }
  const tone = usage.state === 'limited' ? 'danger' : usage.state === 'near' ? 'warning' : undefined
  return (
    <Stack gap="xs">
      <Progress label={`${what} (${label}): ${usage.window ? windowName(usage.window).toLowerCase() : 'usage'} ${Math.round(usage.pct)}%`} value={Math.min(100, Math.max(0, usage.pct))} />
      {usage.resetsAt !== null ? (
        <Text muted={tone === undefined} tone={tone} size="xs">
          {usage.state === 'limited' ? 'At its limit. Resets ' : 'Resets '}
          <RelativeTime at={usage.resetsAt} />
        </Text>
      ) : null}
      {usage.state === 'limited' ? null : forecastLine(usage.limitAt, limitPercent)}
    </Stack>
  )
}

/** The choice in a few words. The percent and the reset time are in the usage lines under it. */
function choiceLine(r: FocusRow): string {
  const why = r.reason.replace(/: \w+ \d+(?:\.\d+)?%.*$/, '')
  if (r.choice === 'spare') return `Spare in use: ${why}`
  return why === 'main account ok' ? 'Main account in use' : `Main account in use: ${why}`
}

function focusRow(s: PanelState, r: FocusRow) {
  const provider = s.providers.find((p) => p.id === r.provider)
  const elsewhere = provider && provider.current !== null && !same(provider.current, r.account)
  return (
    <Stack gap="xs" key={r.provider}>
      <Row justify="between" align="center" gap="sm" wrap>
        <Text weight="medium">{r.name}</Text>
        <Badge tone={r.choice === 'spare' ? 'warning' : 'success'}>{r.accountLabel}</Badge>
      </Row>
      {r.spare ? (
        <Text muted size="xs">
          {choiceLine(r)}
        </Text>
      ) : null}
      {usageLine('Main', r.primaryLabel, r.usage.primary, s.limits.limitPercent)}
      {r.spare && r.spareLabel ? usageLine('Spare', r.spareLabel, r.usage.spare, s.limits.limitPercent) : null}
      {r.choice === 'spare' && r.spareNote ? (
        <Text tone="warning" size="xs">
          {r.spareNote}
        </Text>
      ) : null}
      {elsewhere ? (
        <Text tone="warning" size="xs">
          {`Orca has ${provider.currentLabel} selected now. New chats use that until the next sync.`}
        </Text>
      ) : null}
    </Stack>
  )
}

function nowCard(s: PanelState, working: boolean) {
  const focus = s.focus
  const title = focus ? `Now: ${focus.title}` : 'Now'
  return (
    <Card title={title} description={focus?.path ?? undefined}>
      <Stack gap="md">
        {!s.enabled ? (
          <Text muted>Switching is off. Orca keeps the account you select yourself.</Text>
        ) : !focus ? (
          <Text muted>No local project is in focus.</Text>
        ) : focus.rows.length === 0 ? (
          <Text muted>No account is set for this project. Choose one below.</Text>
        ) : (
          focus.rows.map((r) => focusRow(s, r))
        )}
        <Row justify="end">
          <Button size="sm" variant="outline" icon="refresh" disabled={working || !s.enabled || !!s.error} onPress={() => run(() => plugin.request('sync.now'))}>
            Sync now
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

const WINDOW_NAMES: Record<string, string> = { session: 'Session', weekly: 'Week' }
const windowName = (w: string): string => WINDOW_NAMES[w] ?? w

function overviewAccount(a: OverviewAccount, limitPercent: number) {
  const resets = a.windows.filter((w) => w.resetsAt !== null || w.hasReset)
  return (
    <Stack gap="xs" key={a.id}>
      <Row justify="between" align="center" gap="sm" wrap>
        <Text weight="medium">{a.label}</Text>
        {a.selected ? <Badge tone="success">In use</Badge> : null}
      </Row>
      {a.windows.length === 0 ? (
        <Text muted size="xs">
          No usage reading yet. Orca reads usage while an account is in use.
        </Text>
      ) : (
        a.windows.map((w) => <Progress key={w.window} label={`${a.label}: ${windowName(w.window).toLowerCase()} ${Math.round(w.pct)}%`} value={Math.min(100, Math.max(0, w.pct))} />)
      )}
      {resets.map((w) =>
        w.hasReset ? (
          <Text muted size="xs" key={w.window}>
            {`${windowName(w.window)} has reset since Orca last read it`}
          </Text>
        ) : (
          <Text muted={w.state === 'ok'} tone={w.state === 'limited' ? 'danger' : w.state === 'near' ? 'warning' : undefined} size="xs" key={w.window}>
            {`${windowName(w.window)} ${w.state === 'limited' ? 'is at its limit and resets ' : 'resets '}`}
            <RelativeTime at={w.resetsAt ?? 0} />
          </Text>
        )
      )}
      {a.windows.some((w) => w.state === 'limited') ? null : forecastLine(a.limitAt, limitPercent)}
    </Stack>
  )
}

/** Every account with its usage, whichever project is in focus. */
function overview(s: PanelState) {
  const groups = s.overview ?? []
  if (groups.length === 0) return null
  const many = groups.length > 1
  return (
    <Collapsible title="All accounts" description="Usage of every account, as Orca last read it">
      <Stack gap="md">
        {groups.map((g) => (
          <Stack gap="sm" key={g.provider}>
            {many ? <Heading level={3}>{g.name}</Heading> : null}
            {g.accounts.map((a) => overviewAccount(a, s.limits.limitPercent))}
          </Stack>
        ))}
      </Stack>
    </Collapsible>
  )
}

function switchRow(h: SwitchRow) {
  const where = h.label ?? h.where
  return (
    <Stack gap="xs" key={`${h.at}-${h.provider}`}>
      <Text size="sm">{`${h.name}: ${h.fromLabel ?? 'none'} to ${h.toLabel}${h.choice === 'spare' ? ' (spare)' : ''}${h.dryRun ? ' (dry run)' : ''}`}</Text>
      <Text muted size="xs">
        <RelativeTime at={h.at} />
        {`${where ? `, ${where}` : ''}, ${h.why}`}
      </Text>
      {h.reason ? (
        <Text muted size="xs">
          {h.reason}
        </Text>
      ) : null}
    </Stack>
  )
}

function history(s: PanelState) {
  const rows = s.history ?? []
  return (
    <Collapsible title="Recent switches" description={rows.length === 0 ? 'None yet' : `The last ${rows.length === 1 ? 'one' : rows.length}`}>
      <Stack gap="sm">{rows.length === 0 ? <Text muted size="xs">Nothing has been switched yet.</Text> : rows.map(switchRow)}</Stack>
    </Collapsible>
  )
}

type Option = { value: string; label: string; disabled?: boolean }

/** The options for one provider, plus the value's own option when Orca no longer lists it. */
function withValue(options: Option[], value: string): { options: Option[]; value: string } {
  const hit = options.find((o) => same(o.value, value))
  if (hit) return { options, value: hit.value }
  return { options: [...options, { value, label: `Unknown account ${value.slice(0, 8)}` }], value }
}

function providerEditor(s: PanelState, entry: Entry, p: ProviderInfo, working: boolean) {
  const own = entry.accounts[p.id] ?? null
  const ownSpare = entry.spares[p.id] ?? null
  const inherited = entry.inherited[p.id]
  const locked = working || !!s.error
  const system: Option[] = p.hasSystem ? [{ value: SYSTEM, label: 'System default' }] : []
  const listed: Option[] = p.accounts.map((a) => ({ value: a.id, label: a.label }))
  const unset = entry.path === null ? 'Not set (leave Orca as it is)' : inherited ? `Inherited: ${inherited.label}` : 'Not set (leave Orca as it is)'
  const account = withValue([{ value: INHERIT, label: unset }, ...system, ...listed], own ?? INHERIT)
  const spare = withValue([{ value: NO_SPARE, label: 'No spare' }, ...[...system, ...listed].filter((o) => !same(o.value, own))], ownSpare ?? NO_SPARE)
  const send = (change: { account?: string | null; spare?: string | null }) =>
    // No undefined values: a request with one is refused as invalid input.
    run(() => plugin.request('mapping.set', { path: entry.path, ...(entry.path === null ? {} : { label: entry.title.replace(/ \(folder\)$/, '') }), provider: p.id, ...change }))
  return (
    <Card title={p.name} key={p.id}>
      <Stack gap="sm">
        <Select
          label={`${p.name} account`}
          value={account.value}
          options={account.options}
          disabled={locked}
          onChange={(v) => send({ account: v === INHERIT ? null : v })}
        />
        <Select
          label={`${p.name} spare, for when the account is at its usage limit`}
          value={spare.value}
          options={spare.options}
          disabled={locked || own === null}
          onChange={(v) => send({ spare: v === NO_SPARE ? null : v })}
        />
        {own === null && inherited?.spare ? (
          <Text muted size="xs">
            {`Inherited spare: ${inherited.spareLabel}`}
          </Text>
        ) : null}
        {p.error ? (
          <Text tone="warning" size="xs">
            {`Orca did not list its ${p.name} accounts: ${p.error}`}
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function percentOptions(values: number[], current: number): Option[] {
  const all = values.includes(current) ? values : [...values, current].sort((a, b) => a - b)
  return all.map((v) => ({ value: String(v), label: `${v}%` }))
}

export default function Panel() {
  const s = read(state)
  const error = read(failure)
  const working = read(busy)
  const choice = read(picked)
  if (!s) {
    return error ? (
      <Callout tone="danger" title="The accounts did not load" icon="error">
        {error}
      </Callout>
    ) : (
      <Spinner label="Loading accounts" />
    )
  }
  const entry = s.entries.find((e) => e.key === (choice ?? s.focus?.key ?? 'default')) ?? s.entries[0]
  const locked = working || !!s.error
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>AI account by project</Heading>
        <IconButton icon="refresh" label="Refresh" tooltip="Read the mapping and Orca's accounts again" variant="ghost" disabled={working} onPress={() => run(() => plugin.request('state.get', { fresh: true }))} />
      </Row>
      {error ? (
        <Callout tone="danger" title="That did not work" icon="error">
          {error}
        </Callout>
      ) : null}
      {s.error ? (
        <Callout tone="danger" title="The mapping file has an error" icon="error">
          {`${s.error}. Nothing is switched until it is fixed in ${s.configPath}.`}
        </Callout>
      ) : null}
      {!s.hasFile ? (
        <Callout tone="accent" title="No mapping yet" icon="info">
          Choose an account for a project below. That creates the mapping file.
        </Callout>
      ) : null}
      {s.dryRun ? (
        <Callout tone="warning" title="Dry run" icon="warning">
          The plugin only logs what it would switch.
        </Callout>
      ) : null}
      <Switch label="Switch accounts by project" checked={s.enabled} disabled={locked} onChange={(on) => run(() => plugin.request('enabled.set', { enabled: on }))} />
      {nowCard(s, working)}
      {overview(s)}
      <Separator />
      <Heading level={3}>Accounts for a project</Heading>
      <Select label="Project" value={entry.key} options={s.entries.map((e) => ({ value: e.key, label: e.title }))} onChange={(v) => set(picked, v)} />
      {entry.path ? (
        <Text muted size="xs" truncate>
          {`${entry.path} and the folders in it`}
        </Text>
      ) : (
        <Text muted size="xs">Used by every folder that has no account of its own.</Text>
      )}
      {s.providers.filter((p) => p.shown).map((p) => providerEditor(s, entry, p, working))}
      <Collapsible title="Usage limits and alerts" description="When a spare account takes over">
        <Stack gap="sm">
          <Select
            label="Move to the spare when the account reaches"
            value={String(s.limits.limitPercent)}
            options={percentOptions([80, 85, 90, 95, 100], s.limits.limitPercent)}
            disabled={locked}
            onChange={(v) => run(() => plugin.request('limits.set', { limitPercent: Number(v) }))}
          />
          <Select
            label="Stay on the spare until the account is below"
            value={String(s.limits.keepSparePercent)}
            options={percentOptions(
              [50, 60, 70, 80, 90].filter((v) => v <= s.limits.limitPercent),
              s.limits.keepSparePercent
            )}
            disabled={locked}
            onChange={(v) => run(() => plugin.request('limits.set', { keepSparePercent: Number(v) }))}
          />
          <Switch label="Tell me when a usage limit changes the account" checked={s.notifyOnSwitch} disabled={working} onChange={(on) => run(() => plugin.request('setting.set', { key: 'notifyOnSwitch', value: on }))} />
          <Switch label="Show the account in the status bar" checked={s.statusBar} disabled={working} onChange={(on) => run(() => plugin.request('setting.set', { key: 'statusBar', value: on }))} />
        </Stack>
      </Collapsible>
      {history(s)}
      <Text muted size="xs">
        {`Mapping file: ${s.configPath}${s.version ? ` (plugin ${s.version})` : ''}. A chat keeps the account it started with.`}
      </Text>
    </Stack>
  )
}
