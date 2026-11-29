#!/usr/bin/env node

const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const memory = require("./hippocamp-memory.cjs");
const { formatStatus } = require("./hippocamp-status.cjs");

const exec = promisify(execFile);
const cli = require.resolve("./hippocamp.cjs");
const project = "status-migration-example";
const owner = "project:" + project;
const legacyPath = "projects/" + project + "/open_threads.md";
const upgradeTask = "Verify the migration sample rollout";
const newTask = "Review the sample rollout after upgrade";
const ambiguousTask = "Follow up on the sample without an explicit status";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: npm run eval:status-migration -- --old-package PATH [--lagoon PATH]");
    console.log("Run the Codex upgrade and downgrade against a disposable clone. --old-package points at the installed older package directory.");
    return;
  }
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (!["--old-package", "--lagoon"].includes(flag) || !args[index + 1]) throw new Error("See --help.");
    options[flag] = path.resolve(args[index + 1]);
  }
  if (!options["--old-package"]) throw new Error("Supply --old-package PATH. See --help.");
  const oldRoot = options["--old-package"];
  const oldManifest = require(path.join(oldRoot, "package.json"));
  const oldMemory = require(path.join(oldRoot, "scripts", "hippocamp-memory.cjs"));
  const source = options["--lagoon"];
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "hippocamp-status-upgrade-eval-"));
  const lagoon = path.join(sandbox, "lagoon");
  const codexHome = path.join(sandbox, "codex");
  const git = async (...args) => (await exec("git", args, { cwd: lagoon })).stdout.trim();
  if (source) {
    await exec("git", ["clone", "--no-local", "--quiet", "--", source, lagoon]);
    await git("remote", "remove", "origin");
  } else {
    await exec("git", ["init", "--quiet", "-b", "main", lagoon]);
  }
  await git("config", "user.name", "Hippocamp migration eval");
  await git("config", "user.email", "hippocamp-eval@example.invalid");
  const sourceCommit = source ? await git("rev-parse", "HEAD") : null;
  process.env.HIPPOCAMP_GLOBAL_ROOT = lagoon;
  process.env.HIPPOCAMP_NO_UPDATE_CHECK = "1";
  const readLegacy = () => fs.readFile(path.join(lagoon, legacyPath), "utf8");
  await fs.mkdir(path.join(lagoon, "projects"), { recursive: true });
  await fs.mkdir(path.dirname(path.join(lagoon, legacyPath)));
  await fs.writeFile(path.join(lagoon, legacyPath), "# Open Threads\n\n- [open] " + upgradeTask + "\n- " + ambiguousTask + "\n");
  const eventFile = "projects/" + project + "/events/2025-01-01.md";
  await fs.mkdir(path.dirname(path.join(lagoon, eventFile)));
  await fs.writeFile(path.join(lagoon, eventFile), "# 2025-01-01\n\n## 08:00 - Rollout notes\nCues: release, rollout\n\nThe sample rollout is planned.\n");
  await git("add", "--", legacyPath, eventFile);
  await git("commit", "-qm", "Add status and keyword upgrade examples");
  const baseline = await git("rev-parse", "HEAD");
  const legacyBefore = await readLegacy();
  const projectRoot = path.join(sandbox, "checkouts", project);
  const checks = [];
  const record = (scenario, expected, observed, passed) => {
    checks.push({ scenario, expected, observed, passed: Boolean(passed) });
    console.log((passed ? "PASS" : "FAIL") + " " + scenario + " | expected: " + expected + " | observed: " + observed);
  };
  async function wake(name, reader) {
    const { text } = await reader.wakeUp({ projectRoot, checkUpdate: async () => null });
    await fs.writeFile(path.join(sandbox, name + ".md"), text);
    return text;
  }
  const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, CODEX_HOME: codexHome, XDG_CONFIG_HOME: path.join(sandbox, "config") };
  async function run(...args) {
    const { stdout } = await exec(process.execPath, [cli, ...args], { env });
    return JSON.parse(stdout);
  }
  const upgrade = () => run("upgrade-codex", "--global-root", lagoon, "--codex-home", codexHome);
  console.log("Disposable Lagoon: " + lagoon + " | source: " + (sourceCommit ?? "synthetic examples") + " | older package: " + oldManifest.version);
  const oldBefore = await wake("01-legacy-wake", oldMemory);
  record("Older client before upgrade", "Both legacy tasks visible", "explicit=" + oldBefore.includes(upgradeTask) + ", unclassified source=" + oldBefore.includes(ambiguousTask),
    oldBefore.includes(upgradeTask) && oldBefore.includes(ambiguousTask));

  const first = await upgrade();
  const { data } = await memory.readMemoryStatus(owner);
  const imported = data?.items.find((item) => item.title === upgradeTask);
  const migratedHead = await git("rev-parse", "HEAD");
  const commits = (await git("log", "--format=%s", baseline + ".." + migratedHead)).split("\n");
  const migrationCommits = commits.filter((subject) => subject === "hippocamp: migrate legacy memory status");
  const newWake = await wake("02-upgraded-wake", memory);
  const oldDuring = await wake("03-older-client-after-upgrade", oldMemory);
  record("Actual upgrade", "Explicit action imported once, ambiguous work unclassified, old prose preserved",
    "status=" + imported?.status + ", unclassified scopes in sample=" + data?.unclassified.length + ", status migration commits=" + migrationCommits.length,
    first.ok && imported?.status === "open" && data.unclassified.length === 1
    && newWake.split(upgradeTask).length === 2 && newWake.includes("[unclassified] open_threads.md")
    && !data.items.some((item) => item.title === ambiguousTask)
    && oldDuring.includes(upgradeTask) && (await readLegacy()) === legacyBefore
    && migrationCommits.length === 1 && commits[0] === migrationCommits[0]
    && commits.slice(1).every((subject) => subject === "hippocamp: link event keywords"));
  const repeat = await upgrade();
  record("Repeat upgrade", "No new commit", "changed scopes=" + repeat.lagoon.statusMigration?.changed.length,
    repeat.lagoon.statusMigration?.changed.length === 0 && (await git("rev-parse", "HEAD")) === migratedHead);
  if (!imported) throw new Error("The upgrade did not import the sample record.");

  const searchSample = () => memory.searchMemory({ scope: "project", projectRoot, query: upgradeTask });
  const formerlyOpen = (await searchSample()).results.find((hit) => hit.path === "open_threads.md")?.snippet;
  const at = new Date(Date.parse(imported.transitions[0].at) + 1000).toISOString();
  imported.status = "closed";
  imported.transitions.push({ from: "open", to: "closed", at, outcome: "completed", reason: "Eval verification passed.", evidence: "Eval fixture result." });
  data.items.push({ id: "sample-rollout-review", kind: "action", title: newTask, status: "open", eventIds: [],
    transitions: [{ from: null, to: "open", at, reason: "Task added after migration." }] });
  await memory.writeMemoryFile({ scope: "global", path: "projects/" + project + "/status.md", content: formatStatus(data), sync: false });
  await git("commit", "-qam", "Record work done and added after migration");
  const nowClosed = (await searchSample()).results.find((hit) => hit.path === "open_threads.md")?.snippet;
  record("Upgraded search after closure", "The legacy match displays its current closed status",
    "open before=" + Boolean(formerlyOpen?.includes("[open] " + upgradeTask)) + ", closed after=" + Boolean(nowClosed?.includes("[closed] " + upgradeTask)),
    formerlyOpen?.includes("[open] " + upgradeTask) && nowClosed?.includes("[closed] " + upgradeTask));
  const canonical = (await memory.readMemoryStatus(owner)).content;
  const exported = await run("downgrade-status", "--global-root", lagoon);
  const oldAfter = await wake("04-downgraded-wake", oldMemory);
  const search = await oldMemory.searchMemory({ scope: "project", projectRoot, query: newTask });
  const archive = await fs.readFile(path.join(lagoon, "projects", project, "status.md.disabled"), "utf8");
  record("Downgrade export", "Latest open work visible, closed work absent, canonical history archived, no status file in old search",
    "new work=" + oldAfter.includes(newTask) + ", closed work=" + oldAfter.includes(upgradeTask) + ", history archived=" + (archive === canonical),
    exported.changed.some((scope) => scope.owner === owner) && oldAfter.includes(newTask)
    && oldAfter.includes(ambiguousTask) && oldAfter.includes("[unclassified] open_threads.md")
    && !oldAfter.includes(upgradeTask) && archive === canonical
    && !search.results.some((hit) => hit.path.startsWith("status.md")));
  const repeatExport = await run("downgrade-status", "--global-root", lagoon);
  record("Repeat downgrade", "No changed scopes", "changed scopes=" + repeatExport.changed.length, repeatExport.changed.length === 0);
  await fs.writeFile(path.join(sandbox, "downgrade.diff"), await git("show", "--format=", "HEAD") + "\n");

  const restore = await upgrade();
  const restored = (await memory.readMemoryStatus(owner)).content;
  const restoredWake = await wake("05-reupgraded-wake", memory);
  record("Re-upgrade", "Restore exact status and keep new work visible once", "history exact=" + (restored === canonical),
    restore.lagoon.statusMigration?.changed.some((scope) => scope.owner === owner) && restored === canonical
    && restoredWake.split(newTask).length === 2 && !restoredWake.includes(upgradeTask));
  const statusEventChanges = await git("diff", "--name-only", migratedHead + "^..HEAD", "--", ":(glob)**/events/**");
  const remotes = await git("remote");
  record("Clone boundaries", "Status migration leaves events intact. The existing keyword upgrade can run separately.",
    "event changes by status migration=" + (statusEventChanges || "none") + ", remotes=" + (remotes || "none"),
    !statusEventChanges && !remotes && !(await git("status", "--porcelain"))
    && (await fs.readFile(path.join(lagoon, eventFile), "utf8")).includes("[[rollout]]"));
  const report = { sourceCommit, lagoon, olderVersion: oldManifest.version, checks };
  await fs.writeFile(path.join(sandbox, "eval.json"), JSON.stringify(report, null, 2) + "\n");
  await fs.writeFile(path.join(sandbox, "upgrade.diff"), await git("diff", baseline, migratedHead) + "\n");
  const passed = checks.filter((check) => check.passed).length;
  const cell = (value) => String(value).replaceAll("|", "&#124;").replaceAll("\n", " ");
  const markdown = [
    "# Lagoon status migration eval",
    "",
    passed + " of " + checks.length + " scenarios passed using older Hippocamp " + oldManifest.version + ".",
    sourceCommit ? "Source Lagoon commit: " + sourceCommit + "." : "Source: synthetic examples.",
    "",
    "| Scenario | Expected | Observed | Result |",
    "| --- | --- | --- | --- |",
    ...checks.map((check) => "| " + [check.scenario, check.expected, check.observed, check.passed ? "PASS" : "FAIL"].map(cell).join(" | ") + " |"),
    "",
    "[Upgrade diff](upgrade.diff) · [Downgrade diff](downgrade.diff) · [Older client after downgrade](04-downgraded-wake.md) · [JSON](eval.json)",
    "",
  ].join("\n");
  await fs.writeFile(path.join(sandbox, "eval.md"), markdown);
  console.log(passed + "/" + checks.length + " checks passed | Evidence: " + sandbox);
  if (passed !== checks.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Migration eval failed: " + (error.stderr?.trim() || error.message));
  process.exitCode = 1;
});
