// Sample panel states with made-up accounts: used by the checks (panel.check.ts) and the panel test.
import type { PanelState, Usage, WindowUsage } from './protocol'

const HOUR = 3_600_000
const NOW = Date.now()
const MAIN = '11111111-1111-4111-8111-111111111111'
const SPARE = '22222222-2222-4222-8222-222222222222'
const CLIENT = '33333333-3333-4333-8333-333333333333'

const usage = (pct: number, state: Usage['state'], limitAt: number | null = null): Usage => ({
  state,
  window: 'session',
  pct,
  resetsAt: NOW + 2.5 * HOUR,
  at: NOW,
  limitAt,
  limitWindow: limitAt === null ? null : 'session'
})
const win = (window: string, pct: number, resetsIn: number, state: WindowUsage['state'] = 'ok'): WindowUsage => ({ window, pct, resetsAt: NOW + resetsIn, at: NOW, state, hasReset: false })

/** A mapping with a default, one project of its own, and a spare for the default. */
export const sampleState: PanelState = {
  version: '0.6.3',
  configPath: 'C:\\Users\\me\\AppData\\Roaming\\orca\\ai-account-by-project.json',
  hasFile: true,
  error: null,
  enabled: true,
  dryRun: false,
  notifyOnSwitch: true,
  statusBar: true,
  limits: { limitPercent: 100, keepSparePercent: 80 },
  providers: [
    {
      id: 'claude',
      name: 'Claude',
      shown: true,
      hasSystem: true,
      accounts: [
        { id: MAIN, label: 'Work' },
        { id: SPARE, label: 'Work 2' },
        { id: CLIENT, label: 'Client' }
      ],
      current: MAIN,
      currentLabel: 'Work',
      error: null
    },
    { id: 'codex', name: 'Codex', shown: false, hasSystem: true, accounts: [], current: null, currentLabel: 'none', error: null }
  ],
  entries: [
    { key: 'default', path: null, title: 'Default (every other folder)', kind: 'default', accounts: { claude: MAIN }, spares: { claude: SPARE }, inherited: {} },
    {
      key: 'c:/projects/client',
      path: 'C:\\Projects\\client',
      title: 'client',
      kind: 'project',
      accounts: { claude: CLIENT },
      spares: {},
      inherited: { claude: { account: MAIN, label: 'Work', spare: SPARE, spareLabel: 'Work 2', from: 'Default' } }
    },
    {
      key: 'c:/projects/notes',
      path: 'C:\\Projects\\notes',
      title: 'notes',
      kind: 'project',
      accounts: {},
      spares: {},
      inherited: { claude: { account: MAIN, label: 'Work', spare: SPARE, spareLabel: 'Work 2', from: 'Default' } }
    }
  ],
  focus: {
    key: 'c:/projects/notes',
    title: 'notes',
    path: 'C:\\Projects\\notes',
    rows: [
      {
        provider: 'claude',
        name: 'Claude',
        account: MAIN,
        accountLabel: 'Work',
        choice: 'primary',
        reason: 'main account ok: session 72%, resets in 2h',
        from: 'Default',
        primary: MAIN,
        primaryLabel: 'Work',
        spare: SPARE,
        spareLabel: 'Work 2',
        usage: { primary: usage(72, 'ok', NOW + 0.7 * HOUR), spare: usage(7, 'ok') },
        spareLacks: [],
        spareNote: null
      }
    ]
  },
  overview: [
    {
      provider: 'claude',
      name: 'Claude',
      accounts: [
        { id: MAIN, label: 'Work', selected: true, windows: [win('session', 72, 2.5 * HOUR), win('weekly', 38, 90 * HOUR)], limitAt: NOW + 0.7 * HOUR, limitWindow: 'session' },
        { id: SPARE, label: 'Work 2', selected: false, windows: [win('session', 7, 2.5 * HOUR), win('weekly', 12, 120 * HOUR)], limitAt: null, limitWindow: null },
        { id: CLIENT, label: 'Client', selected: false, windows: [], limitAt: null, limitWindow: null }
      ]
    }
  ],
  history: [
    { at: NOW - 0.4 * HOUR, provider: 'claude', name: 'Claude', from: CLIENT, fromLabel: 'Client', to: MAIN, toLabel: 'Work', where: 'C:\\Projects\\notes', label: 'Default', why: 'project in focus', choice: 'primary', reason: null, dryRun: false },
    { at: NOW - 3 * HOUR, provider: 'claude', name: 'Claude', from: MAIN, fromLabel: 'Work', to: CLIENT, toLabel: 'Client', where: 'C:\\Projects\\client', label: 'client', why: 'project in focus', choice: 'primary', reason: null, dryRun: false }
  ]
}

/** The same project after its main account reached the usage limit. */
export const onSpareState: PanelState = {
  ...sampleState,
  providers: sampleState.providers.map((p) => (p.id === 'claude' ? { ...p, current: SPARE, currentLabel: 'Work 2' } : p)),
  focus: {
    ...sampleState.focus!,
    rows: sampleState.focus!.rows.map((r) => ({
      ...r,
      account: SPARE,
      accountLabel: 'Work 2',
      choice: 'spare' as const,
      reason: 'main account limited: session 100%, resets in 2h',
      usage: { primary: usage(100, 'limited'), spare: usage(18, 'ok') }
    }))
  },
  overview: [
    {
      provider: 'claude',
      name: 'Claude',
      accounts: [
        { id: MAIN, label: 'Work', selected: false, windows: [win('session', 100, 2.5 * HOUR, 'limited'), win('weekly', 41, 90 * HOUR)], limitAt: null, limitWindow: null },
        { id: SPARE, label: 'Work 2', selected: true, windows: [win('session', 18, 2.5 * HOUR), win('weekly', 13, 120 * HOUR)], limitAt: null, limitWindow: null },
        { id: CLIENT, label: 'Client', selected: false, windows: [], limitAt: null, limitWindow: null }
      ]
    }
  ],
  history: [
    {
      at: NOW - 0.1 * HOUR,
      provider: 'claude',
      name: 'Claude',
      from: MAIN,
      fromLabel: 'Work',
      to: SPARE,
      toLabel: 'Work 2',
      where: 'C:\\Projects\\notes',
      label: 'Default',
      why: 'project in focus',
      choice: 'spare',
      reason: 'main account limited: session 100%, resets in 2h',
      dryRun: false
    },
    ...sampleState.history
  ]
}

export const emptyState: PanelState = {
  ...sampleState,
  hasFile: false,
  entries: sampleState.entries.map((e) => ({ ...e, accounts: {}, spares: {}, inherited: {} })),
  focus: { ...sampleState.focus!, rows: [] },
  history: []
}
