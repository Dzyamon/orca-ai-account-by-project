// Where Orca keeps its data and its CLI on this machine. Shared by the worker and the ops CLI.
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Orca's data folder: what Orca names in ORCA_USER_DATA_PATH, else Electron's userData for "orca". */
export function orcaDataDir(env = process.env) {
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  if (process.platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'orca')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca')
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca')
}

/** The `orca` CLI: what Orca names in ORCA_CLI_COMMAND, else its usual place (Windows) or PATH. */
export function orcaCli(env = process.env) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND
  if (process.platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  return 'orca'
}
