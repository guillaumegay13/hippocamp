const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { promisify } = require("node:util");
const dream = require("../scripts/hippocamp-dream.cjs");
const memory = require("../scripts/hippocamp-memory.cjs");
const { formatStatus } = require("../scripts/hippocamp-status.cjs");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hippocamp-status-test-"));
  const previousRoot = process.env.HIPPOCAMP_GLOBAL_ROOT;
  const previousFetch = global.fetch;
  process.env.HIPPOCAMP_GLOBAL_ROOT = root;
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.HIPPOCAMP_GLOBAL_ROOT;
    else process.env.HIPPOCAMP_GLOBAL_ROOT = previousRoot;
    global.fetch = previousFetch;
    await fs.rm(root, { recursive: true, force: true });
  });
  const now = new Date();
  const at = new Date(now - 60000).toISOString();
  const slug = "status-fixture";
  const owner = "project:" + slug;
  const projectRoot = path.join(root, "repositories", slug);
  const folder = path.join(root, "projects", slug);
  const current = "# Current State\n\n- Keep audited state.\n";
  const threads = "# Open Threads\n";
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "current_state.md"), current);
  await fs.writeFile(path.join(folder, "open_threads.md"), threads);
  const record = {
    owner, lastCheckedAt: null, unclassified: [],
    items: [{ id: "check-rollout", kind: "action", title: "Check rollout", status: "open", eventIds: [],
      transitions: [{ from: null, to: "open", at, reason: "Requested verification." }] }],
  };
  const save = (data) => memory.writeMemoryFile({
    scope: "global", path: "projects/" + slug + "/status.md", content: formatStatus(data), sync: false,
  });
  const options = { thresholdChars: 1, targetChars: 15000, write: true, apiKey: "mock", baseUrl: "https://model.invalid", model: "mock" };
  const event = (title, content, timestamp = at) => memory.appendEvent({
    projectRoot, scope: "project", title, content, timestamp, date: timestamp.slice(0, 10), keywords: ["rollout", "verification"], sync: false,
  });
  return { root, now, at, slug, owner, projectRoot, folder, record, save, current, threads, options, event };
}

test("status writes preserve history and require a valid reopening transition", async (t) => {
  const f = await fixture(t);
  await f.save(f.record);
  const altered = structuredClone(f.record);
  altered.items[0].transitions[0].reason = "Rewritten history.";
  await assert.rejects(f.save(altered), /rewrites history for check-rollout/);
  await assert.rejects(f.save({ ...f.record, items: [] }), /missing ID check-rollout/);
  const item = f.record.items[0];
  item.status = "closed";
  const closure = { from: "open", to: "closed", at: f.now.toISOString(), reason: "Completed.", outcome: "completed" };
  item.transitions.push(closure);
  await assert.rejects(f.save(f.record), /closure requires completion evidence/);
  closure.evidence = "Verified the rollout.";
  await f.save(f.record);
  item.status = "open";
  const reopening = { from: "closed", to: "open", at: new Date(Number(f.now) + 1000).toISOString(), reason: "New evidence invalidated verification." };
  item.transitions.push(reopening);
  await assert.rejects(f.save(f.record), /reopening requires new evidence/);
  reopening.evidence = "A verification check failed after reopening.";
  await f.save(f.record);
  assert.deepEqual((await memory.readMemoryStatus(f.owner)).data.items[0].transitions.map((change) => change.to), ["open", "closed", "open"]);
});

test("an expired claim changes only after an explicit check and needs evidence to return to current", async (t) => {
  const f = await fixture(t);
  f.record.items.push({
    id: "rollout-claim", title: "Rollout status", kind: "claim", status: "current", reviewAt: f.now.toISOString(), eventIds: [],
    transitions: [{ from: null, to: "current", at: f.at, reason: "Observed.", evidence: "First rollout check." }],
  });
  await f.save(f.record);
  const read = async () => (await memory.readMemoryStatus(f.owner)).data;
  assert.equal((await memory.checkMemoryStatus({ owner: f.owner, now: f.now })).changes[0].to, "needs review");
  assert.equal((await read()).items[1].status, "current");
  assert.match((await memory.wakeUp({ projectRoot: f.projectRoot, checkUpdate: async () => null })).text, /Last checked: never/);
  await memory.checkMemoryStatus({ owner: f.owner, now: f.now, write: true, sync: false });
  const checked = await read();
  assert.deepEqual(checked.items.map((item) => item.status), ["open", "needs review"]);
  const claim = checked.items[1];
  claim.status = "current";
  claim.reviewAt = new Date(Number(f.now) + 2000).toISOString();
  claim.transitions.push({ from: "needs review", to: "current", at: new Date(Number(f.now) + 1000).toISOString(), reason: "Checked." });
  await assert.rejects(f.save(checked), /requires fresh evidence/);
  claim.transitions.at(-1).evidence = "Observed the rollout record.";
  await f.save(checked);
  assert.deepEqual((await read()).items.map((item) => item.status), ["open", "current"]);
});

test("Dream reports an evidenced proposal, marks linked search history, and isolates invalid status scopes", async (t) => {
  const f = await fixture(t);
  const event = await f.event("Rollout verification finished", "The rollout check passed on the latest run.");
  f.record.items[0].eventIds = [event.timestamp];
  await f.save(f.record);
  const search = await memory.searchMemory({
    projectRoot: f.projectRoot, scope: "project", query: "rollout verification finished",
  });
  const linked = search.results.find((result) => result.id === event.timestamp);
  assert.equal(linked.historical, true);
  assert.equal(linked.statusMatches[0].status, "open");

  const output = {
    current_state_md: f.current, open_threads_md: f.threads,
    closed_threads: [], status_ids: ["check-rollout"],
    status_proposals: [{ id: "check-rollout", to: "closed", reason: "The supplied check passed.", eventId: event.timestamp }],
  };
  const response = JSON.stringify({ output_text: JSON.stringify(output) });
  global.fetch = async () => new Response(response);
  const saved = (await memory.readMemoryStatus(f.owner)).content;
  const result = await dream.dreamProject(f.slug, f.options);
  assert.deepEqual(result.statusProposals, output.status_proposals);
  assert.equal((await memory.readMemoryStatus(f.owner)).content, saved);

  const invalid = path.join(f.root, "projects", "a-invalid");
  await fs.mkdir(invalid);
  await fs.writeFile(path.join(invalid, "status.md"), formatStatus({
    ...f.record, owner: "project:a-invalid", items: [f.record.items[0], f.record.items[0]],
  }));
  const { stdout } = await promisify(execFile)(process.execPath, [
    require.resolve("../scripts/hippocamp-dream.cjs"), "--all", "--dry-run", "--json", "--threshold-chars", "1",
  ], { env: { ...process.env, HIPPOCAMP_NO_UPDATE_CHECK: "1" } });
  const reports = JSON.parse(stdout).results;
  assert.match(reports[0].error, /project:a-invalid\/status\.md: duplicate ID check-rollout/);
  assert.equal(reports[1].skipped, "dry_run");
});

test("Dream leaves the curated files intact when the status checker updates the snapshot in flight", async (t) => {
  const f = await fixture(t);
  await f.save(f.record);
  global.fetch = async () => {
    await memory.checkMemoryStatus({ owner: f.owner, now: f.now, write: true, sync: false });
    return new Response(JSON.stringify({ output_text: JSON.stringify({
      current_state_md: "# Current State\n\n- Older state.",
      open_threads_md: f.threads, closed_threads: [],
      status_ids: ["check-rollout"], status_proposals: [],
    }) }));
  };
  await assert.rejects(dream.dreamProject(f.slug, f.options), /status\.md changed while Dream was running/);
  assert.equal(await fs.readFile(path.join(f.folder, "current_state.md"), "utf8"), f.current);
  assert.equal(await fs.readFile(path.join(f.folder, "open_threads.md"), "utf8"), f.threads);
});

test("status-check reports failed sync while allowing explicit local-only writes", async (t) => {
  const f = await fixture(t);
  await f.save(f.record);
  const cli = require.resolve("../scripts/hippocamp.cjs");
  const args = [cli, "status-check", "--owner", f.owner, "--write"];
  const run = promisify(execFile);
  await assert.rejects(run(process.execPath, args), (error) => {
    const result = JSON.parse(error.stdout);
    return error.code === 1 && result.applied && result.sync.reason === "not_git_repo";
  });
  const { stdout } = await run(process.execPath, [...args, "--no-sync"]);
  assert.equal(JSON.parse(stdout).applied, true);
});
