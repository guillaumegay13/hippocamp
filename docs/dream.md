# Dream

[← Back to README](../README.md)

Dream keeps project wake-up context current and compact. It rewrites only:

```text
projects/<project-slug>/current_state.md
projects/<project-slug>/open_threads.md
```

Dream runs when a project has new indexed events or its wake-up context exceeds `--threshold-chars`. It does not run during normal MCP wake-up or modify append-only events.

Each run reads a chronological batch of up to 20 new indexed event excerpts, independent of existing open threads. The first run starts with the last seven days. After a successful write, a small `<!-- hippocamp-dream-through: ... -->` comment in `current_state.md` records the last event included. The MCP tool `write_memory_file` preserves the saved marker and ignores markers in submitted content. Preserve the marker when editing the file directly. Later runs resume there, including after downtime. Events after the last included event wait for the next run. If the first excerpt alone exceeds the recent-event budget, Dream fails without writing and asks for a larger `--target-chars`. If you remove the comment with a direct edit, Dream starts again with the last seven days.

Dream never drops unfinished work silently. The model must list every open thread it removes or merges, quoting the original bullet with a reason, such as the event that closes it or the bullet it was merged into. A closure counts only when it quotes a distinct original thread that no longer appears word for word. If fewer threads remain than the old count minus the valid closures, the run fails and writes nothing. This is a count check: a model that rewords one thread into two can still hide a dropped one, so review Dream PRs for large projects. The JSON report lists the declared closures under `closedThreads`, so a reviewer can check them.

Recent events use at most half of the evidence budget. The remaining budget supports searches for existing `open_threads.md` bullets. The total evidence budget follows `--target-chars`. The model receives bounded coherent excerpts with source paths and timestamps, never whole event logs or raw indexes.

Dream promotes clear decisions, explicit corrections, and reusable project lessons into `current_state.md`, with source references. It keeps remaining actions in `open_threads.md`, preserves unresolved blockers, and removes completed actions only when evidence supports it. A merged PR does not prove its deployment or follow-up work is done. Uncertain lessons remain in events for normal search.

Projects with indexed events can start without curated summaries. Dream creates the two files, and the scheduled runners include these new files in the project's PR.

Corrections apply across both files: a shipped feature should not remain an implementation task, while unverified deployment stays open. Extra compaction passes must keep source paths and timestamps for retained knowledge and aim below the size limit to leave room for length estimates. Dream writes the review comment itself; the model does not set review progress.

The snapshot may grow within `--target-chars` when new evidence adds useful knowledge. If it exceeds the target, Dream compacts the complete result again. It never crops a wake-up file. After three passes, it fails without writing either file or advancing the event comment if the snapshot still does not fit. Dream also leaves the files intact if another write changed the snapshot during compaction. A project below the threshold with no new indexed evidence is skipped without a model call.

Dry-run is the default:

```bash
npm run dream -- --all --dry-run --json
npm run dream -- --project my-project --write
```

An `--all` scan reports project errors on stderr and lists them in JSON results with `skipped: "error"`. Healthy projects remain eligible. An `--all --write` run attempts every project, then exits nonzero if any project failed. The scheduled GitHub workflow continues after a failed project compaction and reports the failed projects at the end.

`--write` requires a Manifest/OpenAI-compatible Responses API endpoint. The default environment variables are:

- `MANIFEST_BASE_URL`
- `MANIFEST_API_KEY`
- `HIPPOCAMP_DREAM_MODEL` (defaults to `auto`; override if you want a specific provider/model)

The GitHub Actions template at `assets/github-actions/hippocamp-dream.yml` is meant to be copied into the private Lagoon memory repo as `.github/workflows/hippocamp-dream.yml`. It runs on a schedule only, scans projects with new events or oversized wake-up context, and creates or updates one PR per project. With `HIPPOCAMP_DREAM_AUTO_MERGE=true`, Dream squash-merges the PR only when the repository name is `lagoon` and the PR changes only the two curated project files.

## Explicit status pilot

For a project with tracked records in `projects/<slug>/status.md`, schedule the deterministic status checker before Dream. You can preview the review transitions without saving them:

```bash
hippocamp status-check --owner project:example
hippocamp status-check --owner project:example --write
```

Use `--owner global` for global records. The checker records the check time and moves each due current claim to `needs review`. It leaves action states to verified checks or human decisions. Use `--no-sync` with `--write` for an isolated clone or a local-only check.

Dream receives the project's tracked IDs and states. Its response must account for every ID exactly once. It may report proposed transitions backed by supplied event IDs. Proposals appear as `proposal:` lines in text output or under `statusProposals` with `--json`. Review them before recording any transition. If validation fails or the status file changes during compaction, Dream keeps the curated files and reports the project error. Other scopes continue. Dream's PR still contains only the two curated files.

## Railway

Railway can run Dream overnight even when your computer is offline. The included cron service starts once per day at `03:17 UTC`, clones the private Lagoon repo, creates or updates one Dream PR per candidate project, and exits. Set `HIPPOCAMP_DREAM_AUTO_MERGE=true` to enable the same Lagoon-only auto-merge policy.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/hippocamp)

Required template variables:

- `LAGOON_REPOSITORY`: private memory repo in `owner/repository` form
- `GITHUB_TOKEN`: fine-grained GitHub token limited to that repo, with read/write access to Contents and Pull requests
- `MANIFEST_BASE_URL`: Manifest/OpenAI-compatible base URL
- `MANIFEST_API_KEY`: API key for Dream model requests

Optional variables keep the CLI defaults: `HIPPOCAMP_DREAM_MODEL=auto`, `HIPPOCAMP_DREAM_THRESHOLD_CHARS=20000`, and `HIPPOCAMP_DREAM_TARGET_CHARS=15000`. `HIPPOCAMP_DREAM_AUTO_MERGE=true` enables a guarded squash merge for a repository named `lagoon`.

Railway is an optional deployment target. Local MCP reads and writes do not use Railway or require these hosted credentials.
