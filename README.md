# AI account by project (Orca plugin)

Picks the account each [Orca](https://github.com/stablyai/orca) agent runs on from the project
folder, so client work never lands on the wrong subscription. Optionally names a **spare**
account per project, used only while the main one is at its usage limit.

Unofficial community plugin. Tested on **Windows with Claude accounts**. Codex, OpenCode, Devin
and Antigravity accounts, and macOS/Linux, follow the same code paths but are not tested live
yet: reports are welcome.

## Why

Orca keeps one selected account per provider for the whole app. With accounts from several
companies, every new chat or agent uses whichever one was picked last. This plugin selects the
right one when you focus a project and when an agent starts in a terminal.

## What it does

- **On focus:** when you switch to a workspace, it selects that project's account for every
  provider the mapping names (`orca account select`). New chats and agents there use it.
- **On terminal launch:** an agent started in a terminal gets its project's account for that
  one launch (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), without changing the app-wide selection.
- **Spare account:** a rule may name a spare for its main account. The plugin uses the main
  account unless Orca's usage readings show it at its limit, the spare while it is limited, and
  the main one again once its limit window has reset. This also happens while you stay in the
  project: when Orca's readings show the main account reaching its limit, or its window resets,
  the focused project moves at once. A project never moves to an account its own rule does not
  name. When the spare has no usage readings for a model the main account has (for example a
  weekly limit for one model), the panel, tooltip and notification say the spare may not offer
  that model.
- **Per-agent environment:** variables added to one agent's terminal launches in a project, for
  example a separate `GEMINI_CLI_HOME`.

Every provider is optional per project. A provider nobody names is never touched.

## In Orca

| Main account in use | Spare in use | Light theme |
| --- | --- | --- |
| ![The panel with the main account in use and a limit forecast](docs/panel-dark.png) | ![The panel after the main account reached its limit](docs/panel-spare-dark.png) | ![The panel in Orca's light theme](docs/panel-light.png) |

The screenshots show sample accounts.

- **Panel "AI account"** in the right sidebar:
  - **Now:** the focused project, the account in use for each provider and why, how much of its
    limit is used and when it resets.
  - **Limit forecast:** while an account is in use, "At this rate it reaches its limit in 40m",
    worked out from Orca's recent usage readings. Nothing is shown when the account is idle or
    the limit window resets first.
  - **All accounts** (closed until you open it): every account of every provider with its usage
    bars and reset times.
  - **Recent switches:** the last ten, each with the project, the time and the reason. A change
    made in Orca itself, in its account menu or by its own switching at a usage limit, is listed
    too, as "changed in Orca, not by this plugin".
  - **Accounts for a project:** a form to choose the account and the spare for any Orca project
    or mapped folder.
  - **Usage limits and alerts:** the two usage thresholds, and the notification and status bar
    switches.
  - A switch at the top pauses the plugin.
- **Status bar item:** the account that is selected now for the focused project's provider,
  marked when it is the spare. It follows a change you make in Orca's own account menu too. It is
  the account Orca chats use from their next message and new agents get; a terminal agent that
  is already running keeps the account it started with. Clicking it opens the panel.
- **Notification:** when a project moves to its spare account, and when it is back on the main
  one. It can be turned off in the panel or in the plugin's settings.
- **Commands:** *Open the AI account panel*, *Sync account now* and *Pause or resume switching*.

## Install

In Orca: **Settings → Plugins**, add the community marketplace, find *AI account by project*.
Or from a terminal:

```sh
orca plugin install Dzyamon/orca-ai-account-by-project
```

Orca shows the access the plugin gets and asks you to approve: it runs its own code with full
access, reads your projects and workspaces, keeps its own two settings, and shows desktop
notifications.

## Set up the mapping

The mapping is your own file, `ai-account-by-project.json`, in Orca's data folder:

| System | Path |
| --- | --- |
| Windows | `%APPDATA%\orca\ai-account-by-project.json` |
| macOS | `~/Library/Application Support/orca/ai-account-by-project.json` |
| Linux | `~/.config/orca/ai-account-by-project.json` |

The plugin does nothing until this file exists. The panel creates it with your first choice, or
write it by hand. It is read fresh on every event, so edits apply at once. See [`config.example.json`](config.example.json):

```json
{
  "default": { "label": "Personal", "accounts": { "claude": "system" } },
  "rules": [
    { "path": "C:\\work\\client-a", "label": "Client A", "accounts": { "claude": "<account id>" } },
    { "path": "C:\\work\\company", "label": "Company",
      "accounts": { "claude": "<main account id>" },
      "spares": { "claude": "<spare account id>" } }
  ]
}
```

- `accounts` maps a provider (`claude`, `codex`, `opencode`, `devin`, `antigravity`) to an
  account id from `orca account list --agent <provider>`, or `system` for the provider's own
  login. Antigravity has no `system`.
- `rules[].path` matches that folder and everything under it. The most specific rule wins. A
  worktree Orca keeps outside its project is matched by its project folder.
- A provider a rule does not name comes from a broader rule, then from `default`.
- `spares` names a spare for the main account **of the same entry**. A rule with a main account
  and no spare has none, even when `default` has one.
- `env` maps an agent id (`gemini`, `claude`, `codex`, …) to variables for its terminal
  launches: `"env": { "gemini": { "GEMINI_CLI_HOME": "C:\\Users\\me\\gemini-client-a" } }`.
  `ORCA_*` names are refused.
- `"enabled": false` stops the plugin without uninstalling it. `followFocus` and `launchHook`
  turn each half off.
- `limits` (optional): `{ "limitPercent": 100, "keepSparePercent": 90, "windows": ["session", "weekly"] }`.
  `keepSparePercent` cannot be higher than `limitPercent`; a higher value is read as `limitPercent`.

### How the spare is chosen

1. The main account, while it is under `limitPercent` in every listed window.
2. The spare, while the main account is limited. If both are limited, the one that resets first.
3. The main account again once its limited window has reset. While the spare is in use and the
   main one is still at `keepSparePercent` or more, it stays on the spare.
4. With no usage reading for the main account: whichever of the two is selected now.

The choice is made when you focus a workspace, when an agent starts, and while the project stays
in focus when the main account reaches its limit or its limit window resets (checked when Orca
writes new usage readings and once a minute). Orca chats use the new account from their next
message; a terminal agent that is already running keeps the account it started with.

## Command line (optional)

Clone this repository to get a small CLI (Node 22+). It edits the same mapping file.

```sh
node bin/ops.mjs list                      # the rules
node bin/ops.mjs add <path> --label "Client A" --claude "<id, label or email>"
node bin/ops.mjs add <path> --claude-spare "<id, label or email>"   # or: none
node bin/ops.mjs remove <path>
node bin/ops.mjs status                    # selected accounts, usage, the choice per rule and why
node bin/ops.mjs dry-run                   # every Orca workspace and what focusing it would do
node bin/ops.mjs sync <path> [--dry-run]   # select the accounts for a path now
node bin/ops.mjs send <chat id> "<message>" # send to a chat on its own project's account
```

`sync` is useful right before something starts agents for a project you are not focused on.

`send` is for scripts and automations that message a chat you may not be focused on. An open Orca
chat takes the selected account when its next turn starts, so such a message would run on the
account of the project in focus. `send` waits until the chat is idle (`--wait <seconds>`, 60 by
default; then exit code 2 and nothing is sent), selects the chat's account, sends, waits until
Orca has recorded which account took the message, and puts the selection back. It warns when the
message ran on another account. `-` as the message reads it from stdin; `--dry-run` sends nothing.
The chat id is the one `orca agent list` shows.

## What it touches

- Runs the `orca` CLI: `orca account list` and `orca account select`.
- Reads two files in Orca's data folder: `claude-profiles/selected-host` (which Claude account
  is selected) and `orca-usage-readings.json` (how much of each account's limit is used).
- Reads its own mapping file. The panel and the CLI also write it, each with a backup of the
  previous version (the panel keeps the last 20 in `ai-account-by-project-backups` beside it).
- Writes `ai-account-by-project-history.json` beside the mapping: the last ten switches
  (time, provider, the two accounts, project, reason) and the account id of each provider as
  last seen. Nothing else is kept.
- Reads the names and folders of your Orca projects, to list them in the panel.
- `ops send` only: reads from Orca's `agent-session-domain.db`, read-only, which account took the
  message it sent (never the messages), and keeps a lock file beside the mapping while it runs.
- It does not read credentials or tokens, does not use the network, and collects nothing.

## Limits

- The selection is app-wide per provider. With two projects open, the last focused one decides
  what the chats use. Orca's own usage indicator shows the selected account, not the one a
  given chat started on. Terminal agents that are already running keep their account.
- Chats started in a workspace you are not focused on use whatever is selected at that moment.
  Orca has no hook for chat launches; only terminal launches are set per launch. The same goes for
  messages that reach a background chat, such as an automation's or a worker's report: use
  `ops send` in your own scripts. Messages Orca delivers itself cannot be covered. During a
  `send` (some seconds) the chat's account is the selected one for all of Orca.
- The usage readings file and the Claude pointer file are Orca internals, not a public API. A
  future Orca release may change them. The plugin then falls back to the main account, or keeps
  the current selection when there is no reading. The forecast and the usage bars then show
  nothing.
- The limit forecast carries the recent rate forward. It is an estimate, and it changes when your
  pace changes.
- Orca has its own account switching at a usage limit. It may move a session to any saved
  account; this plugin goes back to the project's own accounts the next time you focus it.
- Remote (SSH) and WSL workspaces are left alone.
- The panel sets accounts and spares. Per-agent `env`, `followFocus`, `launchHook` and the
  usage windows are set in the file.
- *Open the AI account panel* shows the panel in the right sidebar of the open project. With no
  project open, Orca has no sidebar to show it in and the command says so.
- A plugin cannot add a field to Orca's "add project" dialog: a new project appears in the
  panel's Project list once Orca has it.

## Uninstall

`orca plugin uninstall dzyamon.ai-account-by-project`, then delete the mapping file and
`ai-account-by-project-history.json` if you no longer want them. The plugin leaves the last selected accounts as they are.

## Development

```sh
orca plugin validate .
orca plugin test .     # the resolver, the switcher, mapping edits, the panel, the worker
orca plugin check .    # renders the panel in its sample scenarios
orca plugin types .    # editor types for src/panel.tsx
```

MIT licence.
