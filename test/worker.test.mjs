// Mounts the real worker the way Orca does (orca/testing), in dry-run mode so no account is switched.
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

process.env.ORCA_PROFILE_SWITCH_DRY_RUN = '1'
delete process.env.ORCA_PROFILE_SWITCH_CONFIG // the default: ai-account-by-project.json in Orca's data folder
delete process.env.ORCA_CLAUDE_PROFILE_POINTER // Orca's own terminals set it: never the live file here
// A copy: the worker writes its history file beside the mapping.
const data = mkdtempSync(join(tmpdir(), 'ai-account-worker-'))
cpSync(fileURLToPath(new URL('./fixture-orca-data', import.meta.url)), data, { recursive: true })
after(() => rmSync(data, { recursive: true, force: true }))
process.env.ORCA_USER_DATA_PATH = data

const { mountWorker, mockHost } = await import('orca/testing')
const main = await import('../src/worker.mjs')

test('the agent.launch.before hook routes a acme terminal launch to the Acme profile home', async () => {
  const host = mockHost({ results: { 'workspace.readContext': null, 'project.list': { projects: [], truncated: false } } })
  const worker = await mountWorker(main, { host })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'aaaa0001::C:\\Projects\\acme::workspace:0001',
    workspaceKind: 'folder',
    command: 'claude',
    env: {}
  })
  assert.equal(decision.kind, 'continue')
  assert.match(decision.event.env.CLAUDE_CONFIG_DIR, /claude-profiles\\33333333-3333-4333-8333-333333333333\\home$/)
  await worker.deactivate()
})
