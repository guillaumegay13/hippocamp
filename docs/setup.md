# Setup

[← Back to README](../README.md)

## Install

```bash
npx hippocamp@latest install
```

To install into one agent only:

```bash
npx hippocamp@latest install-claude
npx hippocamp@latest install-codex
npx hippocamp@latest install-grok
```

Upgrade with the same command: `npx hippocamp@latest upgrade`. When older events need it, an upgrade also brings them to the current keyword format, as one local Lagoon commit. Event files with uncommitted changes are left for a later upgrade. Restart your agents afterwards to load the new version. You don't have to watch for releases: once a day, `wake_up` asks npm for the latest version (2-second limit; the answer is cached in `~/.hippocamp/update-check.json`). When a newer one exists, the agent tells you and asks before upgrading. Nothing installs on its own. Set `HIPPOCAMP_NO_UPDATE_CHECK=1` to turn the check off. Installers default to `~/.lagoon` as the memory repo; pass `--global-root /absolute/path/to/lagoon` to use another clone.

Installed through npx, the installer copies the package to `~/.hippocamp/<version>/` and registers that copy, so the server starts without npx or network and keeps working if npm cleans its cache. From a source checkout, `npm install` then `npm run install:claude` (or `install:codex`, `install:grok`) registers the checkout directly.

The Codex installer refreshes `~/.codex/AGENTS.md`. The Claude installer refreshes `~/.claude/CLAUDE.md`. The Grok installer refreshes `~/.grok/rules/hippocamp.md` and registers the MCP server with `HIPPOCAMP_AGENT=grok`.
Managed instruction blocks tell the agent to call `wake_up` at the start of new top-level coding tasks before repo exploration or edits.

### Status migration and downgrade

Upgrade imports uniquely labeled `[open]` and `[blocked]` action bullets from committed `open_threads.md` and `open_loops.md` files. It marks files with ambiguous legacy entries as `unclassified` and keeps their prose visible. The migration creates one local Git commit for the changed scopes. It skips a scope with uncommitted edits or an existing ordinary `status.md` note. The installer reports skipped scopes and the reason.

Restart all agents on the shared Lagoon after upgrading. The older package can still read the legacy notes at the time of the upgrade. For a downgrade, use the current package to export current status before switching package versions:

```sh
hippocamp downgrade-status
```

Pass `--global-root PATH` to select a different Lagoon. The command commits a local export of active work, including work added after upgrade, and archives full status history in `status.md.disabled`. The export exits with status 1 if it skips a scope. Check the reported reason and commit or reconcile that scope before switching packages. Later upgrades restore the same IDs and transitions. If an older client changed the generated section, the upgrade keeps those edits and reports the scope for reconciliation.

## Lagoon Repo

Hippocamp keeps memory in a local Git repo. The installer creates `~/.lagoon` if it is missing. To use memory you already have on another machine, clone it first:

```bash
git clone git@github.com:YOUR_USER/lagoon.git ~/.lagoon
```

The repo should usually be private. Pushing memory to a private remote keeps it available across machines and agent environments while still using normal Git access controls. Hippocamp does not need a GitHub token for local MCP mode; it uses your normal local Git credentials.

Memory works locally without a remote. To back it up privately and share it across machines, create a private remote:

```bash
gh repo create lagoon --private --source ~/.lagoon --remote origin --push
```

If push auth is not configured yet, use your preferred GitHub setup. With GitHub CLI:

```bash
gh auth login
gh auth setup-git
cd ~/.lagoon
git push --dry-run
```

Once `git push --dry-run` works from `~/.lagoon`, Hippocamp can sync memory.

## Configuration

Environment variables are optional for local use:

- `HIPPOCAMP_GLOBAL_ROOT`: local Lagoon clone path. Default: `~/.lagoon`
- `HIPPOCAMP_PROJECT_ROOT`: project root used to infer the current project slug. Default: current working directory
- Git worktrees, including Conductor workspaces, resolve to the main repository name so every workspace shares the same project memory.
- An empty folder (nothing but `.git`, like a fresh agent session folder) has no project: project memory falls back to global memory, so these sessions start clean and stay searchable from everywhere.
- `MANIFEST_BASE_URL`: OpenAI-compatible base URL used by `hippocamp dream --write`
- `MANIFEST_API_KEY`: API key used by `hippocamp dream --write`
- `HIPPOCAMP_DREAM_MODEL`: model used by Dream. Default: `auto`
- `HIPPOCAMP_DREAM_THRESHOLD_CHARS`: wake-up size required before Dream proposes compaction. Default: `20000`
- `HIPPOCAMP_DREAM_TARGET_CHARS`: target combined size for `current_state.md` and `open_threads.md`. Default: `15000`
- `HIPPOCAMP_DREAM_AUTO_MERGE`: set to `true` for a guarded squash merge in a repository named `lagoon`
