// `orca plugin check` renders the panel once per scenario. Each scenario answers `state.get`
// itself, so a check never reads the mapping file or the accounts of the machine it runs on.
import { defineCheck } from 'orca/testing'
import { emptyState, onSpareState, sampleState } from './samples'

export default defineCheck({
  mapped: { requests: { 'state.get': sampleState } },
  onSpare: { requests: { 'state.get': onSpareState } },
  noMapping: { requests: { 'state.get': emptyState } },
  paused: { requests: { 'state.get': { ...sampleState, enabled: false } } },
  brokenFile: { requests: { 'state.get': { ...sampleState, focus: null, error: 'rules[0].path must be an absolute path' } } },
  // No project in focus and no accounts listed: the form and the sections under it fit in one frame.
  noFocus: { requests: { 'state.get': { ...sampleState, focus: null, overview: [] } } },
  // The spare has no reading for a model the main account uses: a warning under the row.
  spareLacksModel: {
    requests: {
      'state.get': {
        ...onSpareState,
        focus: { ...onSpareState.focus!, rows: onSpareState.focus!.rows.map((r) => ({ ...r, spareLacks: ['Opus'], spareNote: 'Work 2 has no Opus usage, so it may not offer it: pick another model in chats that use it.' })) }
      }
    }
  },
  light: { theme: 'light', requests: { 'state.get': onSpareState } }
})
