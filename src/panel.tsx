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
import type { Entry, FocusRow, PanelState, ProviderInfo, Usage } from './protocol'

const INHERIT = '__inherit'
const NO_SPARE = '__none'
const SYSTEM = 'system'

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
}

function usageLine(what: string, label: string, usage: Usage | null) {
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
      <Progress label={`${what} (${label}): ${usage.window ?? 'usage'} ${Math.round(usage.pct)}%`} value={Math.min(100, Math.max(0, usage.pct))} />
      {usage.resetsAt !== null ? (
        <Text muted={tone === undefined} tone={tone} size="xs">
          {usage.state === 'limited' ? 'At its limit. Resets ' : 'Resets '}
          <RelativeTime at={usage.resetsAt} />
        </Text>
      ) : null}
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
      {usageLine('Main', r.primaryLabel, r.usage.primary)}
      {r.spare && r.spareLabel ? usageLine('Spare', r.spareLabel, r.usage.spare) : null}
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
            options={percentOptions([50, 60, 70, 80, 90], s.limits.keepSparePercent)}
            disabled={locked}
            onChange={(v) => run(() => plugin.request('limits.set', { keepSparePercent: Number(v) }))}
          />
          <Switch label="Tell me when a usage limit changes the account" checked={s.notifyOnSwitch} disabled={working} onChange={(on) => run(() => plugin.request('setting.set', { key: 'notifyOnSwitch', value: on }))} />
          <Switch label="Show the account in the status bar" checked={s.statusBar} disabled={working} onChange={(on) => run(() => plugin.request('setting.set', { key: 'statusBar', value: on }))} />
        </Stack>
      </Collapsible>
      <Text muted size="xs">
        {`Mapping file: ${s.configPath}${s.version ? ` (plugin ${s.version})` : ''}. A chat keeps the account it started with.`}
      </Text>
    </Stack>
  )
}
