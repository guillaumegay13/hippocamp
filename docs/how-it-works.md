# How It Works

[← Back to README](../README.md)

## What It Stores

- durable preferences and working style
- current project state and open threads
- meaningful events and decisions
- references to commits, PRs, issues, reviews, and CI instead of duplicated GitHub facts

## Why Git

Git is a practical default for agent memory:

- Auditable: every memory change has a diff, author, timestamp, and commit history.
- Readable: memory stays as Markdown files that humans and agents can inspect without a special UI.
- Collaborative: multiple agents and humans can review, branch, merge, and roll back the same memory repo.
- Portable: a private remote lets the same memory follow you across machines and agent environments.
- Agent-native: coding agents are already connected to GitHub through MCP, CLIs, or local Git credentials, so Hippocamp does not need an external database, hosted dependency, or separate token setup.

## Memory Layout

Global memory lives in:

```text
~/.lagoon/
```

Project memory lives in:

```text
~/.lagoon/projects/<project-slug>/
```

Suggested files:

```text
identity.md
how_i_work.md
preferences.md
open_loops.md
events/YYYY-MM-DD.md
events/YYYY-MM-DD.index.json
projects/<project-slug>/
  project.md
  current_state.md
  open_threads.md
  events/YYYY-MM-DD.md
  events/YYYY-MM-DD.index.json
```

## MCP Tools

The local MCP server exposes:

- `wake_up`
- `read_memory_file`
- `write_memory_file`
- `append_event`
- `list_memory_files`
- `search_memory`
- `sync_memory`

Typical agent flow:

1. Call `wake_up` at the start of a top-level task.
2. Read the returned global and project memory.
3. Use `search_memory` for task-specific recall after wake-up.
4. Use `append_event` for meaningful milestones, with a title and 1-8 concise keywords.
5. Update curated files like `current_state.md` and `open_threads.md` before finishing.

Writes sync by default. Hippocamp processes using the same Lagoon take turns writing memory, committing, pushing, and pulling. `wake_up` and a `sync_memory` with nothing to send pull fast-forward only. Remote Git commands use existing credentials without prompting. Pulls and fetches have a 10-second timeout, and pushes have a 30-second timeout. Sync only commits in the Lagoon's own repository.

If a push fails because another clone pushed first, Hippocamp fetches and rebases committed changes when there are no tracked edits, then retries the push. It never automatically stashes local edits. If its rebase hits a conflict, it aborts the rebase, retains the local commits, and reports the conflicting paths. If the clone already has a Git operation or unresolved conflict, finish or abort that operation before saving or syncing with Hippocamp.

When a write reports `sync.committed: true` and `sync.pushed: false`, the change is saved locally. Run `sync_memory` once the remote is reachable or after reconciling the listed conflicts. Avoid appending the same event again to retry a push.

Event writes update a sibling `events/YYYY-MM-DD.index.json` file. The Markdown event remains the canonical memory; the sidecar is rebuildable. Search ranks indexed events and curated files with BM25 and typo tolerance ([MiniSearch](https://github.com/lucaong/minisearch)), weighting keywords above titles and titles above bodies. It returns small coherent evidence blocks from indexed events; an event found only by its keywords or title returns its first paragraphs. If no indexed result is strong enough, it returns no event result instead of scanning whole event logs.

## Explicit status pilot

A scope with tracked status uses a single Git-backed `status.md`. The installer can create it during [legacy migration](setup.md#status-migration-and-downgrade). Put it at the Lagoon root for global items or at `projects/<slug>/status.md` for project items. Each item has one owner. Use links from other project notes when they need to refer to the same work.

Use the heading and fenced JSON format below. Actions use `open`, `blocked`, or `closed`. Claims use `current`, `needs review`, or `superseded`. A current claim requires a UTC `reviewAt` timestamp. Assign new work a new ID. Record an explicit transition to reopen existing work under its original ID.

````markdown
# Memory Status

```json
{
  "owner": "project:example",
  "lastCheckedAt": null,
  "items": [
    {
      "id": "verify-rollout",
      "kind": "action",
      "title": "Verify the production rollout",
      "status": "open",
      "eventIds": [],
      "transitions": [
        {
          "from": null,
          "to": "open",
          "at": "2026-11-29T10:00:00Z",
          "reason": "The rollout still needs verification."
        }
      ]
    }
  ],
  "unclassified": []
}
```
````

The first transition records the initial state. Later transitions record `from`, `to`, `at`, and `reason`. Add `evidence` with a stable reference for verified changes. Classifying a claim as `current` and reopening a closed action require evidence. A closure requires `outcome: "completed"` with evidence or `outcome: "cancelled"` with an explicit decision in the reason. Keep earlier transitions and closed records. Use `unclassified` entries with `source` and `reason` for legacy notes that still need a human decision.

Use `write_memory_file` with the project scope and a resolvable Git checkout. An ambiguous project write fails. To name the owner explicitly, use the global-relative path `projects/<slug>/status.md` and the matching `project:<slug>` record owner. A global status record uses `owner: "global"`. The dedicated checker writes `lastCheckedAt`.

Wake-up shows open and blocked actions, claims that need review, and any unclassified notes. It shows the last saved check time. Search keeps historical event excerpts and includes current status when the record links to an event via its ISO timestamp in `eventIds`. An exact stable ID returns the record summary.

For scheduling and evaluation, see [Dream](dream.md#explicit-status-pilot) and [Development](development.md#explicit-status-eval).

## Memory Rules

- Keep memory concise.
- Prefer curated summaries over raw event history.
- Give events a short `Keywords:` section; keywords weigh the most in search ranking. `append_event` writes each keyword as a `[[keyword]]` wiki link, so a graph view such as Obsidian's groups events by topic. Install and upgrade convert clear keyword bullets in older events, including legacy `Cues:` sections, to this format and commit the change in the Lagoon; the next memory sync pushes it. A file is rewritten only if search reads exactly the same keywords from it afterwards.
- Do not duplicate GitHub-owned facts such as commits, PRs, issues, reviews, or CI results.
- Store artifact references plus the missing rationale, preference, assumption, or follow-up context.
- Use project scope for project-specific state.
- Use global scope only for durable context that should follow you across projects.

Events are stamped automatically with agent/session provenance when available (`Agent:` / `Session:` lines). Installers set `HIPPOCAMP_AGENT`; session defaults to a process-lifetime id. No manual config is required.

Example event content:

```md
Agent: claude
Session: mcp-a1b2c3d4

Keywords:
- [[local-first]]
- [[token-free]]
- [[install-story]]

References:
- commit: abc1234
- pr: #12

Decision:
Keep the local MCP path token-free and rely on normal git credentials.

Why:
This reduces onboarding friction for open-source users and avoids cloud auth concerns in the MVP.
```

## What This Is Not

- Not a hosted cloud service
- Not a database
- Not a notes app
- Not a vector store
- Not a queue

The cloud/API version can be redesigned later. The MVP is intentionally local-first and Git-native.
