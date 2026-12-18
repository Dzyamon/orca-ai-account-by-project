// The panel <-> worker contract, declared once: src/panel.tsx reads it, src/worker.mjs answers it.

/** Usage of one account from Orca's own readings; `pct` is null when Orca has no reading yet. */
export type Usage = {
  state: 'limited' | 'near' | 'ok' | 'unknown'
  window: string | null
  pct: number | null
  resetsAt: number | null
  at: number | null
  /** When it reaches its limit at the recent rate (ms), and in which window; null when there is nothing to say. */
  limitAt: number | null
  limitWindow: string | null
}

/** One usage window of one account, for the overview. A window that has reset reads 0%. */
export type WindowUsage = {
  window: string
  pct: number
  resetsAt: number | null
  at: number
  state: 'limited' | 'near' | 'ok'
  hasReset: boolean
}

export type OverviewAccount = {
  id: string
  label: string
  /** The account selected in Orca now. */
  selected: boolean
  windows: WindowUsage[]
  limitAt: number | null
  limitWindow: string | null
}

/** One account switch the plugin made. */
export type Switch = {
  at: number
  provider: string
  name: string
  from: string | null
  fromLabel: string | null
  to: string
  toLabel: string
  where: string | null
  label: string | null
  why: string
  choice: 'primary' | 'spare'
  reason: string | null
  dryRun: boolean
}

/** One provider in the focused project: the account chosen now and why. */
export type FocusRow = {
  provider: string
  name: string
  account: string
  accountLabel: string
  choice: 'primary' | 'spare'
  reason: string
  from: string
  primary: string
  primaryLabel: string
  spare: string | null
  spareLabel: string | null
  usage: { primary: Usage; spare: Usage | null }
  /** Models the main account has a usage reading for and the spare has none. */
  spareLacks: string[]
  /** A sentence about those models for the person, or null. */
  spareNote: string | null
}

export type ProviderInfo = {
  id: string
  name: string
  shown: boolean
  hasSystem: boolean
  accounts: { id: string; label: string }[]
  current: string | null
  currentLabel: string
  error: string | null
}

/** `default`, an Orca project, or a folder the mapping file names. */
export type Entry = {
  key: string
  path: string | null
  title: string
  kind: 'default' | 'project' | 'rule'
  accounts: Record<string, string>
  spares: Record<string, string>
  inherited: Record<string, { account: string; label: string; spare: string | null; spareLabel: string | null; from: string }>
}

export type PanelState = {
  version: string | null
  configPath: string
  hasFile: boolean
  error: string | null
  enabled: boolean
  dryRun: boolean
  notifyOnSwitch: boolean
  statusBar: boolean
  limits: { limitPercent: number; keepSparePercent: number }
  providers: ProviderInfo[]
  entries: Entry[]
  focus: { key: string; title: string; path: string | null; rows: FocusRow[] } | null
  /** Every account of every provider on screen, with the usage Orca has read for it. */
  overview: { provider: string; name: string; accounts: OverviewAccount[] }[]
  /** The last ten switches, newest first. */
  history: Switch[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel shows. `fresh` asks Orca for its account lists again. */
    'state.get': { input: { fresh?: boolean } | undefined; output: PanelState }
    /** `path: null` is the default entry; `account: null` inherits; `spare: null` removes the spare. */
    'mapping.set': {
      input: { path: string | null; label?: string; provider: string; account?: string | null; spare?: string | null }
      output: PanelState
    }
    'limits.set': { input: { limitPercent?: number; keepSparePercent?: number }; output: PanelState }
    'enabled.set': { input: { enabled: boolean }; output: PanelState }
    'setting.set': { input: { key: 'notifyOnSwitch' | 'statusBar'; value: boolean }; output: PanelState }
    'sync.now': { output: PanelState }
  }
  interface PluginPanelEvents {
    /** Something changed (focus, a switch, the mapping): ask for `state.get` again. */
    'state.changed': Record<string, never>
  }
}
