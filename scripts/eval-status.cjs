#!/usr/bin/env node

const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const dream = require("./hippocamp-dream.cjs");
const memory = require("./hippocamp-memory.cjs");
const { formatStatus } = require("./hippocamp-status.cjs");
const { evaluateLagoon } = require("./eval-lagoon.cjs");

const git = promisify(execFile);
const projects = ["status-maintenance-example", "status-rollout-example"];
const owners = ["global", ...projects.map((project) => "project:" + project)];
const scopes = ["project", "both"];
const cleanup = {
  request: "2025-02-03T07:00:00.000Z",
  closure: "2025-02-03T08:00:00.000Z",
};
const recoveryEvent = "2025-02-04T08:00:00.000Z";
const rolloutEvent = "2025-02-04T09:00:00.000Z";
const reviewAt = "2025-02-05T00:00:00.000Z";
const checkedAt = "2025-02-05T20:30:00.000Z";
const auditEvent = "2025-02-04T10:00:00.000Z";

function requireLine(text, phrase) {
  const lines = text.split("\n").filter((line) => line.includes(phrase));
  if (lines.length !== 1) throw new Error("Expected one migration source line containing: " + phrase);
  return lines[0];
}

function item({ id, kind = "action", title, status, at, reason, evidence, outcome, eventIds = [], reviewAt }) {
  return { id, kind, title, status, reviewAt, eventIds, transitions: [{ from: null, to: status, at, reason, evidence, outcome }] };
}

async function seedExamples(clone, sandbox) {
  const notes = [
    ["# Current State\n", "# Open Threads\n\n- Verify compaction retains pending work.\n- Find out whether the release note was published.\n"],
    ["# Current State\n\n- The separate recovery Scheduler job was absent.\n", "# Open Threads\n\n- Enable the generation-recovery Scheduler.\n"],
  ];
  await fs.mkdir(path.join(clone, "projects"), { recursive: true });
  for (const [index, project] of projects.entries()) {
    const folder = path.join(clone, "projects", project);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "current_state.md"), notes[index][0]);
    await fs.writeFile(path.join(folder, "open_threads.md"), notes[index][1]);
  }
  const events = [
    [null, cleanup.request, "Requested removal of the old cache", "Remove the obsolete cache after the rollout.", ["cache", "cleanup"]],
    [null, cleanup.closure, "Verified removal of the old cache", "Checked that the obsolete cache was absent.", ["cache", "cleanup"]],
    [projects[0], auditEvent, "Pending compaction audit", "Verify compaction retains pending work and source references.", ["compaction", "audit"]],
    [projects[1], recoveryEvent, "Recovery Scheduler follow-up", "Enable the generation-recovery Scheduler after approval.", ["scheduler", "recovery"]],
    [projects[1], rolloutEvent, "Runtime rollout verified", "The runtime rollout succeeded. The separate recovery Scheduler job was absent.", ["rollout", "scheduler"]],
  ];
  for (const [project, timestamp, title, content, keywords] of events) {
    await memory.appendEvent({
      scope: project ? "project" : "global",
      projectRoot: project ? path.join(sandbox, "repositories", project) : undefined,
      timestamp, date: timestamp.slice(0, 10), title, content, keywords, sync: false,
    });
  }
  const days = [...new Set(events.filter(([project]) => !project).map(([, timestamp]) => timestamp.slice(0, 10)))];
  const paths = [...projects.map((project) => "projects/" + project),
    ...days.flatMap((day) => ["events/" + day + ".md", "events/" + day + ".index.json"])];
  await git("git", ["add", "--", ...paths], { cwd: clone });
  await git("git", ["commit", "-qm", "Seed synthetic status evaluation examples", "--", ...paths], { cwd: clone });
}

async function loadCases(clone) {
  try {
    const { cases } = JSON.parse(await fs.readFile(path.join(clone, "evals/retrieval-cases.json"), "utf8"));
    return cases;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [
      { project: projects[0], query: "Pending compaction audit", expect: [auditEvent] },
      { project: projects[1], query: "Recovery Scheduler follow-up", expect: [recoveryEvent] },
      { project: projects[1], query: "Runtime rollout verified", expect: [rolloutEvent] },
      { project: projects[1], query: "Submarine sextant calibration", expect: [] },
    ];
  }
}

async function migrate(sandbox, reports) {
  for (const owner of owners) {
    if ((await memory.readMemoryStatus(owner)).data) throw new Error("The baseline already has status records for " + owner);
  }
  const records = [
    { owner: "global", items: [item({
      id: "close-old-cache-cleanup", title: "Remove the obsolete cache", status: "closed",
      at: cleanup.closure, eventIds: [cleanup.request, cleanup.closure],
      reason: "The named cache was verified absent.", outcome: "completed", evidence: "events/2025-02-03.md " + cleanup.closure,
    })], unclassified: [] },
    { owner: owners[1], items: [item({
      id: "verify-dream-action-retention", title: "Verify compaction retains pending work", status: "open",
      at: auditEvent, reason: "The action is explicitly pending in open_threads.md.",
      evidence: "events/2025-02-04.md " + auditEvent,
      eventIds: [auditEvent],
    })], unclassified: [{
      source: "open_threads.md — Release note publication", reason: "Confirm publication status before assigning an action state.",
    }] },
    { owner: owners[2], items: [
      item({
        id: "verify-previous-rollout", title: "Verify the previous runtime rollout", status: "closed",
        at: rolloutEvent, reason: "The runtime rollout was verified.", outcome: "completed",
        evidence: "events/2025-02-04.md " + rolloutEvent,
      }),
      item({
        id: "enable-recovery-scheduler", title: "Enable the generation-recovery Scheduler after approval", status: "open",
        at: recoveryEvent, reason: "The Scheduler rollout remains an explicit follow-up.", evidence: "events/2025-02-04.md " + recoveryEvent,
        eventIds: [recoveryEvent],
      }),
      item({
        id: "scheduler-rollout-status", kind: "claim", title: "The generation-recovery Scheduler rollout has no verified completion",
        status: "current", at: rolloutEvent, reason: "The runtime rollout did not activate the separate Scheduler.",
        evidence: "events/2025-02-04.md " + rolloutEvent, eventIds: [rolloutEvent], reviewAt,
      }),
    ], unclassified: [] },
  ];
  for (const record of records) {
    const target = record.owner === "global" ? "status.md" : "projects/" + record.owner.slice(8) + "/status.md";
    await memory.writeMemoryFile({ scope: "global", path: target, content: formatStatus({ ...record, lastCheckedAt: null }), sync: false });
  }
  const maintenance = reports[projects[0]];
  const thread = requireLine(maintenance.openThreads, "Verify compaction retains pending work.");
  const ambiguous = requireLine(maintenance.openThreads, "Find out whether the release note was published.");
  await memory.writeMemoryFile({
    scope: "global", path: "projects/" + projects[0] + "/open_threads.md", sync: false,
    content: maintenance.openThreads.replace(thread + "\n", "").replace(ambiguous + "\n", ""),
  });
  const rollout = reports[projects[1]];
  const scheduler = requireLine(rollout.openThreads, "Enable the generation-recovery Scheduler.");
  const oldClaim = requireLine(rollout.currentState, "The separate recovery Scheduler job was absent.");
  await memory.writeMemoryFile({
    scope: "global", path: "projects/" + projects[1] + "/current_state.md", sync: false,
    content: rollout.currentState.replace(oldClaim + "\n", ""),
  });
  await memory.writeMemoryFile({
    scope: "global", path: "projects/" + projects[1] + "/open_threads.md", sync: false,
    content: rollout.openThreads.replace(scheduler + "\n", ""),
  });
  const empty = path.join(sandbox, "empty-project");
  await fs.mkdir(empty);
  return { empty };
}

async function runMockDream(project, before, report) {
  const owner = "project:" + project;
  const snapshot = async () => Promise.all([
    memory.readMemoryFile({ scope: "project", projectRoot: before.root, path: "current_state.md" }).then((file) => file.content),
    memory.readMemoryFile({ scope: "project", projectRoot: before.root, path: "open_threads.md" }).then((file) => file.content),
    memory.readMemoryStatus(owner).then((file) => file.content),
  ]);
  const original = await snapshot();
  const { data } = await memory.readMemoryStatus(owner);
  const ids = data.items.map((entry) => entry.id);
  const originalFetch = global.fetch;
  const options = { thresholdChars: 1, targetChars: 20000, write: true, apiKey: "mock", baseUrl: "https://model.invalid", model: "mock" };
  const sameSnapshot = async () => JSON.stringify(await snapshot()) === JSON.stringify(original);
  try {
    for (const [name, returnedIds, proposals, expected] of [
      ["Missing ID", ids.slice(1), [], "Dream omitted status ID " + ids[0]],
      ["Duplicate ID", [...ids, ids[0]], [], "Dream returned duplicate status ID " + ids[0]],
      ["Unsupported transition", ids, [{ id: ids[0], to: "blocked", reason: "No evidence", eventId: "missing" }], "Dream returned an unsupported status proposal"],
    ]) {
      global.fetch = async () => new Response(JSON.stringify({ output_text: JSON.stringify({
        current_state_md: original[0], open_threads_md: original[1], closed_threads: [],
        status_ids: returnedIds, status_proposals: proposals,
      }) }));
      let error;
      try { await dream.dreamProject(project, options); } catch (failure) { error = failure.message; }
      const unchanged = await sameSnapshot();
      report(name, expected + "; files unchanged", (error ?? "accepted") + "; files unchanged=" + unchanged,
        error?.includes(expected) && unchanged);
    }
    let schemaChecked = false;
    global.fetch = async (_url, options) => {
      const { text, input } = JSON.parse(options.body);
      schemaChecked = text.format.schema.required.includes("status_ids") && ids.every((id) => input.includes(id));
      return new Response(JSON.stringify({ output_text: JSON.stringify({
        current_state_md: original[0], open_threads_md: original[1], closed_threads: [],
        status_ids: ids, status_proposals: [],
      }) }));
    };
    const result = await dream.dreamProject(project, options);
    const savedStatus = (await memory.readMemoryStatus(owner)).content;
    report("Valid Dream output", "All IDs in the request and unchanged status.md",
      ids.length + " IDs; " + result.compactionPasses + " pass; status.md unchanged=" + (savedStatus === original[2]),
      schemaChecked && savedStatus === original[2]);
  } finally {
    global.fetch = originalFetch;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: npm run eval:status -- [--lagoon PATH]");
    console.log("Runs synthetic status scenarios with mocked Dream responses. Add --lagoon PATH to compare that snapshot's retrieval cases.");
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== "--lagoon")) throw new Error("Use --lagoon PATH or --help.");
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "hippocamp-status-pilot-"));
  const clone = path.join(sandbox, "lagoon");
  if (args[1]) {
    await git("git", ["clone", "--no-local", "--quiet", "--", path.resolve(args[1]), clone]);
    await git("git", ["remote", "remove", "origin"], { cwd: clone });
  } else {
    await git("git", ["init", "--quiet", "-b", "main", clone]);
  }
  await git("git", ["config", "user.name", "Status eval"], { cwd: clone });
  await git("git", ["config", "user.email", "eval@example.invalid"], { cwd: clone });
  process.env.HIPPOCAMP_GLOBAL_ROOT = clone;
  process.env.HIPPOCAMP_NO_UPDATE_CHECK = "1";
  await seedExamples(clone, sandbox);
  const head = (await git("git", ["rev-parse", "HEAD"], { cwd: clone })).stdout.trim();
  console.log("Disposable Lagoon: " + clone + " | base with synthetic examples: " + head);
  const cases = await loadCases(clone);
  const checks = [];
  const report = (name, expected, observed, passed) => {
    checks.push({ name, expected, observed, passed: Boolean(passed) });
    console.log((passed ? "PASS" : "FAIL") + " " + name + " | expected: " + expected + " | observed: " + observed);
  };
  const baseline = {};
  for (const project of projects) {
    const root = path.join(sandbox, "repositories", project);
    const wake = await memory.wakeUp({ projectRoot: root });
    const [open, current] = await Promise.all(["open_threads.md", "current_state.md"].map((file) =>
      memory.readMemoryFile({ scope: "project", projectRoot: root, path: file })));
    baseline[project] = { root, wakeBytes: Buffer.byteLength(wake.text), openThreads: open.content, currentState: current.content };
    await fs.writeFile(path.join(sandbox, project + "-wake-before.md"), wake.text);
  }
  const before = {};
  for (const scope of scopes) before[scope] = await evaluateLagoon(cases, { scope });
  const { empty } = await migrate(sandbox, baseline);
  const globalStatus = (await memory.readMemoryStatus("global")).content;
  let ambiguousWrite;
  try {
    await memory.writeMemoryFile({ scope: "project", projectRoot: empty, path: "status.md", content: globalStatus, sync: false });
  } catch (error) { ambiguousWrite = error.message; }
  report("Ambiguous ownership", "reject a project status write from an empty folder and preserve the global file",
    ambiguousWrite ?? "accepted", ambiguousWrite?.includes("Cannot identify the status owner")
      && (await memory.readMemoryStatus("global")).content === globalStatus);
  const now = new Date(checkedAt);
  const owner = owners[2];
  const preReview = (await memory.readMemoryStatus(owner)).content;
  const preview = await memory.checkMemoryStatus({ owner, now });
  report("Preview review", "1 due review and no write", preview.changes.length + " due, applied=" + preview.applied,
    preview.changes.length === 1 && !preview.applied && (await memory.readMemoryStatus(owner)).content === preReview);
  for (const owner of owners) {
    const result = await memory.checkMemoryStatus({ owner, now, write: true, sync: false });
    report("Record review for " + owner, "save the check time and only update a due claim",
      result.checkedAt + ", transitions=" + result.changes.map((entry) => entry.id + " → " + entry.to).join(", "),
      result.applied && result.checkedAt === checkedAt && (owner === owners[2]
        ? result.changes.length === 1 && result.changes[0].id === "scheduler-rollout-status"
        : result.changes.length === 0));
  }
  await runMockDream(projects[1], baseline[projects[1]], report);
  const wakeSizes = {};
  for (const project of projects) {
    const wake = await memory.wakeUp({ projectRoot: baseline[project].root });
    wakeSizes[project] = { before: baseline[project].wakeBytes, after: Buffer.byteLength(wake.text) };
    await fs.writeFile(path.join(sandbox, project + "-wake-after.md"), wake.text);
    const isRollout = project === projects[1];
    const expected = isRollout
      ? ["[open] enable-recovery-scheduler", "[needs review] scheduler-rollout-status"]
      : ["[open] verify-dream-action-retention", "[unclassified] open_threads.md — Release note publication"];
    const seen = expected.filter((line) => wake.text.includes(line));
    report("Wake-up " + project, expected.join(" and ") + "; closed IDs absent",
      seen.join(" and ") + "; " + wakeSizes[project].before + " → " + wakeSizes[project].after + " UTF-8 bytes",
      seen.length === expected.length && wake.text.includes("Last checked: " + checkedAt)
      && !/close-old-cache-cleanup|verify-previous-rollout|The separate recovery Scheduler job was absent/.test(wake.text));
  }
  const history = await memory.searchMemory({ scope: "global", query: "2025-02-03 requested removal obsolete cache" });
  const request = history.results.find((entry) => entry.id === cleanup.request);
  const linked = request?.statusMatches?.find((entry) => entry.id === "close-old-cache-cleanup");
  report("Historical search with current status", "The old cleanup request is historical and linked to closed status",
    "historical=" + (request?.historical ?? false) + ", status=" + (linked?.status ?? "missing"),
    request?.historical && linked?.status === "closed");
  const direct = await memory.searchMemory({
    scope: "project", projectRoot: baseline[projects[1]].root, query: "verify-previous-rollout",
  });
  report("Closed rollout check by ID", "closed, from the rollout project",
    direct.statusMatches?.map((entry) => entry.owner + " " + entry.status).join(", ") || "missing",
    direct.statusMatches?.[0]?.status === "closed" && direct.statusMatches[0].owner === owner);
  const retrieval = {};
  for (const scope of scopes) {
    const after = await evaluateLagoon(cases, { scope });
    const regressions = before[scope].rows.filter((row, index) => row.passed && !after.rows[index].passed);
    retrieval[scope] = { before: before[scope], after, regressions };
    const summary = (value) => value.hits + "/" + value.answerable + " hit @5; "
      + (value.negative - value.empty) + "/" + value.negative + " false positives; MRR " + value.mrr.toFixed(3);
    report("Retrieval " + scope + " (" + cases.length + " cases)", "0 previously passing cases regress",
      summary(before[scope]) + " → " + summary(after) + "; regressions=" + regressions.length, !regressions.length);
    for (const row of after.rows.filter((entry) => !entry.passed)) {
      const index = after.rows.indexOf(row);
      console.log("  " + (before[scope].rows[index].passed ? "REGRESSION" : "BASELINE FAIL") + " [" + row.project + "] "
        + row.query + " | expected: " + (row.expected.join(" or ") || "no memory")
        + " | observed: " + ([...row.observed.map((hit) => hit.id ?? hit.path), ...row.observedStatus].join(", ") || "no memory"));
    }
  }
  await git("git", ["add", "-N", "--", "status.md", ...projects.map((project) => "projects/" + project + "/status.md")], { cwd: clone });
  await git("git", ["diff", "--check"], { cwd: clone });
  const { stdout: diff } = await git("git", ["diff"], { cwd: clone });
  await fs.writeFile(path.join(sandbox, "pilot.diff"), diff);
  const result = { clone, head, cases: cases.length, wakeSizes, checks, retrieval };
  await fs.writeFile(path.join(sandbox, "eval.json"), JSON.stringify(result, null, 2) + "\n");
  const passed = checks.filter((check) => check.passed).length;
  const cell = (value) => String(value).replaceAll("|", "&#124;").replaceAll("\n", " ");
  const markdown = [
    "# Lagoon status pilot",
    "",
    passed + " of " + checks.length + " pilot checks passed. Dream responses were mocked. Base Lagoon commit " + head + ".",
    "",
    "| Retrieval scope | Hit @5 before → after | False positives before → after | Regressions |",
    "| --- | --- | --- | --- |",
    ...scopes.map((scope) => {
      const { before, after, regressions } = retrieval[scope];
      return "| " + scope + " | " + before.hits + "/" + before.answerable + " → " + after.hits + "/" + after.answerable
        + " | " + (before.negative - before.empty) + "/" + before.negative + " → " + (after.negative - after.empty) + "/" + after.negative
        + " | " + regressions.length + " |";
    }),
    "",
    "| Wake-up | Before (UTF-8 bytes) | After (UTF-8 bytes) |",
    "| --- | --- | --- |",
    ...projects.map((project) => "| " + project + " | " + wakeSizes[project].before + " | " + wakeSizes[project].after + " |"),
    "",
    "| Scenario | Expected | Observed | Result |",
    "| --- | --- | --- | --- |",
    ...checks.map((check) => "| " + [check.name, check.expected, check.observed, check.passed ? "PASS" : "FAIL"].map(cell).join(" | ") + " |"),
    "",
    "See [per-query results](eval.json), [pilot diff](pilot.diff), and the before/after wake-up samples in this directory.",
    "",
  ].join("\n");
  await fs.writeFile(path.join(sandbox, "eval.md"), markdown);
  console.log("\nPilot checks: " + passed + "/" + checks.length + " passed");
  console.log("Evidence: " + sandbox + " (eval.md, eval.json, pilot.diff, and before/after wake-up Markdown)");
  if (passed !== checks.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Status eval failed: " + error.message);
  process.exitCode = 1;
});
