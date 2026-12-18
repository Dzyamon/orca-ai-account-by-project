// Orca plugin entry: wires the switcher to Orca's events, hooks and the `orca` CLI.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultConfigPath, parseConfig, readAccountList } from './core.mjs'
import { orcaCli as findOrcaCli, orcaDataDir as findOrcaDataDir } from './paths.mjs'
import { createSwitcher } from './switcher.mjs'

let switcher = null

function runOrca(cli, args) {
  return new Promise((resolve, reject) => {
    execFile(cli, [...args, '--json'], { timeout: 15000, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message} ${String(stderr || stdout).slice(0, 300)}`))
      try {
        resolve(JSON.parse(stdout).result)
      } catch (e) {
        reject(e)
      }
    })
  })
}

export default function activate(orca) {
  const env = process.env
  const dryRun = env.ORCA_PROFILE_SWITCH_DRY_RUN === '1'
  const orcaDataDir = findOrcaDataDir(env)
  const configPath = env.ORCA_PROFILE_SWITCH_CONFIG || defaultConfigPath(orcaDataDir)
  const orcaCli = findOrcaCli(env)
  const pointer = env.ORCA_CLAUDE_PROFILE_POINTER || join(orcaDataDir, 'claude-profiles', 'selected-host')
  const readingsFile = join(orcaDataDir, 'orca-usage-readings.json')
  let lastConfigError = null

  switcher = createSwitcher({
    orcaDataDir,
    userHome: homedir(),
    codexHome: join(homedir(), '.codex'),
    host: orca.host,
    log: (m) => orca.log(m),
    homeExists: (p) => existsSync(p),
    readClaudePointer: () => {
      try {
        return readFileSync(pointer, 'utf8')
      } catch {
        return null
      }
    },
    readReadings: () => {
      try {
        return JSON.parse(readFileSync(readingsFile, 'utf8'))
      } catch {
        return null
      }
    },
    readConfig: () => {
      try {
        const cfg = parseConfig(readFileSync(configPath, 'utf8'))
        lastConfigError = null
        return cfg
      } catch (e) {
        const msg = e?.code === 'ENOENT' ? `no mapping file yet, doing nothing: create ${configPath} (see the README)` : `config ${configPath} unusable, doing nothing: ${e?.message ?? e}`
        if (msg !== lastConfigError) orca.log(msg)
        lastConfigError = msg
        return null
      }
    },
    listAccounts: async (provider) =>
      dryRun ? { active: null, accounts: [] } : readAccountList(provider, await runOrca(orcaCli, ['account', 'list', '--agent', provider])),
    selectAccount: async (provider, id) => {
      if (dryRun) return orca.log(`[dry run] would run: orca account select --agent ${provider} --account ${id}`)
      await runOrca(orcaCli, ['account', 'select', '--agent', provider, '--account', id])
    }
  })

  orca.events.on('workspace.changed', (payload) => switcher.onWorkspaceChanged(payload))
  orca.hooks.on('agent.launch.before', (event, next) => switcher.onLaunch(event, next))
  orca.log(`ai-account-by-project active (config ${configPath}${dryRun ? ', dry run' : ''})`)
}

export function deactivate() {
  switcher?.dispose()
  switcher = null
}
