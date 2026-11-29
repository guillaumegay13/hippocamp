const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { prepareLagoon } = require("../scripts/install-common.cjs");
const memory = require("../scripts/hippocamp-memory.cjs");
const { formatStatus, parseStatus } = require("../scripts/hippocamp-status.cjs");

async function fixture(t, legacy = "# Open Threads\n\n- [open] Verify rollout\n- Talk to support\n") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hippocamp-status-migration-"));
  const saved = process.env.HIPPOCAMP_GLOBAL_ROOT;
  process.env.HIPPOCAMP_GLOBAL_ROOT = root;
  t.after(async () => {
    if (saved === undefined) delete process.env.HIPPOCAMP_GLOBAL_ROOT;
    else process.env.HIPPOCAMP_GLOBAL_ROOT = saved;
    await fs.rm(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const project = path.join(root, "projects", "demo");
  await fs.mkdir(project, { recursive: true });
  const read = (file) => fs.readFile(path.join(project, file), "utf8");
  const write = (file, content) => fs.writeFile(path.join(project, file), content);
  await write("open_threads.md", legacy);
  await write("current_state.md", "# Current State\n");
  git("add", ".");
  git("commit", "-qm", "Fixture");
  return { root, git, read, write, legacy };
}

test("upgrade imports explicit status in one commit and leaves legacy wake-up readable", async (t) => {
  const legacy = [
    "# Open Threads", "", "- [open] Verify rollout", "- [blocked] Wait for a device", "- Talk to support",
    "- [open] Multi-line context", "  - Nested requirement",
    "", "```md", "- [open] Example only", "```", "",
  ].join("\r\n");
  const f = await fixture(t, legacy);
  const result = await prepareLagoon(f.root);
  assert.deepEqual(result.statusMigration.changed, [{ owner: "project:demo", items: 2, unclassified: 1 }]);
  assert.equal(await f.read("open_threads.md"), legacy);
  const data = parseStatus(await f.read("status.md"), "project:demo");
  assert.deepEqual(data.items.map((item) => [item.title, item.status]), [
    ["Verify rollout", "open"], ["Wait for a device", "blocked"],
  ]);
  const wake = await memory.wakeUp({ projectRoot: path.join(f.root + "-sources", "demo"), checkUpdate: async () => null });
  assert.equal(wake.text.match(/Verify rollout/g).length, 1);
  assert.match(wake.text, /\[unclassified\] open_threads\.md/);
  assert.match(wake.text, /Talk to support/);
  const head = f.git("rev-parse", "HEAD");
  assert.equal(f.git("log", "-1", "--format=%s"), "hippocamp: migrate legacy memory status");
  assert.equal((await prepareLagoon(f.root)).statusMigration.changed.length, 0);
  assert.equal(f.git("rev-parse", "HEAD"), head);
});

test("downgrade exports the latest pending work and re-upgrade restores its IDs and history", async (t) => {
  const f = await fixture(t);
  await prepareLagoon(f.root);
  const { data } = await memory.readMemoryStatus("project:demo");
  const item = data.items[0];
  item.status = "closed";
  const at = new Date(Date.parse(item.transitions[0].at) + 1000).toISOString();
  item.transitions.push({ from: "open", to: "closed", at, outcome: "completed", reason: "Verified.", evidence: "Rollout log." });
  data.items.push({ id: "confirm-release", title: "Confirm release", kind: "action", status: "open", eventIds: [],
    transitions: [{ from: null, to: "open", at, reason: "New follow-up." }] });
  await f.write("status.md", formatStatus(data));
  f.git("commit", "-qam", "Update canonical status");
  const canonical = await f.read("status.md");
  assert.equal((await memory.migrateMemoryStatus({ root: f.root, downgrade: true })).changed.length, 1);
  assert.equal(await f.read("status.md.disabled"), canonical);
  await assert.rejects(f.read("status.md"), { code: "ENOENT" });
  const legacy = await f.read("open_threads.md");
  assert.match(legacy, /\[open\] Confirm release/);
  assert.match(legacy, /Talk to support/);
  assert.doesNotMatch(legacy, /Verify rollout/);
  assert.equal((await memory.migrateMemoryStatus({ root: f.root, downgrade: true })).changed.length, 0);
  await f.write("open_threads.md", legacy + "\n- New prose from the older client.\n");
  f.git("commit", "-qam", "Older client update");
  assert.equal((await prepareLagoon(f.root)).statusMigration.changed.length, 1);
  assert.equal(await f.read("status.md"), canonical);
  await assert.rejects(f.read("status.md.disabled"), { code: "ENOENT" });
  assert.match(await f.read("open_threads.md"), /New prose from the older client/);
  assert.doesNotMatch(await f.read("open_threads.md"), /Memory status for older Hippocamp/);
});

test("upgrade preserves staged edits and leaves changed legacy exports for reconciliation", async (t) => {
  const f = await fixture(t);
  await f.write("open_threads.md", f.legacy + "- Uncommitted task\n");
  f.git("add", "projects/demo/open_threads.md");
  const skipped = await prepareLagoon(f.root);
  assert.match(skipped.statusMigration.skipped[0].reason, /uncommitted changes/);
  assert.match(await f.read("open_threads.md"), /Uncommitted task/);
  await assert.rejects(f.read("status.md"), { code: "ENOENT" });
  f.git("commit", "-qm", "Approve legacy changes");
  await prepareLagoon(f.root);
  await memory.migrateMemoryStatus({ root: f.root, downgrade: true });
  const changed = (await f.read("open_threads.md")).replace("[open] Verify rollout", "[blocked] Verify rollout");
  await f.write("open_threads.md", changed);
  f.git("commit", "-qam", "Older client changed status");
  const result = await prepareLagoon(f.root);
  assert.match(result.statusMigration.skipped[0].reason, /older-client status section changed/i);
  assert.equal(await f.read("open_threads.md"), changed);
  await assert.rejects(f.read("status.md"), { code: "ENOENT" });
});

test("a failed migration commit restores only the paths it changed", async (t) => {
  const f = await fixture(t);
  await f.write("unrelated.md", "User changes\n");
  f.git("add", "projects/demo/unrelated.md");
  const hook = path.join(f.root, ".git", "hooks", "pre-commit");
  await fs.writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const head = f.git("rev-parse", "HEAD");
  if (process.platform === "win32") return t.skip("The test uses a POSIX Git hook.");
  const result = await prepareLagoon(f.root);
  assert.ok(result.hints.some((hint) => /Status migration could not finish/.test(hint)));
  assert.equal(await f.read("open_threads.md"), f.legacy);
  await assert.rejects(f.read("status.md"), { code: "ENOENT" });
  assert.equal(f.git("diff", "--cached", "--name-only"), "projects/demo/unrelated.md");
  assert.equal(f.git("rev-parse", "HEAD"), head);
});

test("an existing ordinary status.md keeps its content and search behavior", async (t) => {
  const f = await fixture(t);
  const original = "# Release Dashboard\n\n- Check the zebra rollout calendar.\n";
  await f.write("status.md", original);
  f.git("add", "projects/demo/status.md");
  f.git("commit", "-qm", "Add a normal status note");
  const result = await prepareLagoon(f.root);
  assert.match(result.statusMigration.skipped[0].reason, /existing note/);
  assert.equal(await f.read("status.md"), original);
  assert.equal((await memory.readMemoryStatus("project:demo")).data, null);
  const search = await memory.searchMemory({
    scope: "project", projectRoot: path.join(f.root + "-sources", "demo"), query: "zebra rollout calendar",
  });
  assert.ok(search.results.some((hit) => hit.path === "status.md"));
  assert.equal((await memory.migrateMemoryStatus({ root: f.root, downgrade: true })).changed.length, 0);
  assert.equal(await f.read("status.md"), original);
});

test("downgrade CLI rejects blank and unborn roots and accepts a quoted home path", async (t) => {
  const f = await fixture(t);
  await prepareLagoon(f.root);
  const cli = require.resolve("../scripts/hippocamp.cjs");
  const run = (root, env = process.env) => execFileSync(process.execPath,
    [cli, "downgrade-status", "--global-root", root], { env, encoding: "utf8", stdio: "pipe" });

  const head = f.git("rev-parse", "HEAD");
  assert.throws(() => run(""), (error) => error.status === 1 && /Use --global-root PATH/.test(error.stderr));
  assert.equal(f.git("rev-parse", "HEAD"), head);

  const unborn = path.join(f.root, "unborn");
  await fs.mkdir(unborn);
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: unborn, stdio: "pipe" });
  assert.throws(() => run(unborn), (error) => error.status === 1 && JSON.parse(error.stdout).reason === "no_commit");

  const home = path.dirname(f.root);
  const result = JSON.parse(run("~/" + path.basename(f.root), { ...process.env, HOME: home, USERPROFILE: home }));
  assert.equal(result.changed.length, 1);
  assert.match(await f.read("open_threads.md"), /Memory status for older Hippocamp/);
});
