const crypto = require("node:crypto");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const { execFile } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const { promisify } = require("node:util");
const MiniSearch = require("minisearch");
const lockfile = require("proper-lockfile");
const { STATUS_FILE, isStatusDocument, parseStatus, formatStatus, validateStatusUpdate, reviewStatus, renderStatus } = require("./hippocamp-status.cjs");
const { STATUS_ARCHIVE, statusMigration, omitImportedStatusLines, showImportedStatusInSearch } = require("./hippocamp-status-migration.cjs");

const execFileAsync = promisify(execFile);

const DEFAULT_GLOBAL_FILES = [
  "identity.md",
  "how_i_work.md",
  "preferences.md",
  "open_loops.md",
];

const DEFAULT_PROJECT_FILES = [
  "project.md",
  "current_state.md",
  "open_threads.md",
];

const EVENT_INDEX_VERSION = 1;
const SEARCH_CANDIDATE_LIMIT = 60;
const SEARCH_FIELD_BOOST = { keywords: 3, heading: 2 };
const SEARCH_FUZZY_DISTANCE = 0.2;
const SEARCH_INDEX_CACHE_LIMIT = 8;
const SEARCH_EXCERPT_MAX_CHARS = 1200;
// Below this share of a question's rare-word weight, the best match is about something else.
const SEARCH_MIN_RARE_WORD_COVERAGE = 0.3;
const QUESTION_STOPWORDS = new Set(
  "the and for with does did our are was were what which when where why how who can this that from have has had should would could there their them they you your use used about into after before over then than any all".split(" "),
);
const GIT_NETWORK_TIMEOUT_MS = 10_000;
const GIT_PUSH_TIMEOUT_MS = 30_000;
const LAGOON_LOCK_DIRECTORY = ".hippocamp-sync.lock";
const DREAM_REVIEW_MARKER = /^<!-- hippocamp-dream-through: (\d{4}-\d{2}-\d{2}T[\d:.]+Z) -->\s*$/gm;
const searchIndexCache = new Map();
const PROCESS_SESSION_ID = `mcp-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

const AGENT_NAME_ALIASES = {
  claude: "claude",
  "claude-code": "claude",
  "claude code": "claude",
  anthropic: "claude",
  codex: "codex",
  "openai-codex": "codex",
  cursor: "cursor",
  "cursor-ide": "cursor",
  windsurf: "windsurf",
  grok: "grok",
  "grok-build": "grok",
  vscode: "vscode",
  "visual-studio-code": "vscode",
};

function expandHomePath(value) {
  if (!value) {
    return value;
  }

  if (value === "~") {
    return os.homedir();
  }

  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }

  return value;
}

function getGlobalRepoRoot() {
  return path.resolve(expandHomePath(process.env.HIPPOCAMP_GLOBAL_ROOT || "~/.lagoon"));
}

function getGlobalRoot() {
  return getGlobalRepoRoot();
}

function getProjectRoot(projectRoot) {
  return path.resolve(expandHomePath(projectRoot || process.env.HIPPOCAMP_PROJECT_ROOT || getWorkingDirectory()));
}

// A long-running MCP server keeps its cwd after the worktree it started in is deleted.
function getWorkingDirectory() {
  try {
    return process.cwd();
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }

    throw new Error("The working directory no longer exists, likely a deleted worktree. Pass projectRoot.");
  }
}

function findGitRootSync(startPath) {
  let current = path.resolve(startPath);

  while (true) {
    if (fsSync.existsSync(path.join(current, ".git"))) {
      return current;
    }

    const parent = path.dirname(current);

    if (parent === current) {
      return null;
    }

    current = parent;
  }
}

function findRepositoryRootSync(startPath) {
  const gitRoot = findGitRootSync(startPath);

  if (!gitRoot) {
    return null;
  }

  const gitFile = path.join(gitRoot, ".git");

  if (!fsSync.statSync(gitFile).isFile()) {
    return gitRoot;
  }

  const match = fsSync.readFileSync(gitFile, "utf8").trim().match(/^gitdir:\s*(.+)$/i);

  if (!match) {
    return gitRoot;
  }

  const gitDir = path.resolve(gitRoot, match[1]);
  const commonDirFile = path.join(gitDir, "commondir");

  if (!fsSync.existsSync(commonDirFile)) {
    return gitRoot;
  }

  const commonDir = path.resolve(gitDir, fsSync.readFileSync(commonDirFile, "utf8").trim());
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : gitRoot;
}

function isProjectRepository(projectRoot) {
  const resolvedProjectRoot = getProjectRoot(projectRoot);
  return (
    fsSync.existsSync(resolvedProjectRoot) &&
    fsSync.statSync(resolvedProjectRoot).isDirectory() &&
    findGitRootSync(resolvedProjectRoot) !== null
  );
}

function slugifyProjectName(value) {
  // macOS can report the same accented folder name in NFC or NFD form.
  const slug = value
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug || "project";
}

// An existing folder with nothing but .git (a fresh session or scratch folder) is not a project.
function isEmptyFolder(folder) {
  try {
    return fsSync.readdirSync(folder).every((name) => name === ".git");
  } catch {
    return false;
  }
}

// Null when the folder is empty: project memory then falls back to global memory.
function getProjectSlug(projectRoot) {
  const resolvedProjectRoot = getProjectRoot(projectRoot);
  const folder = findRepositoryRootSync(resolvedProjectRoot) || resolvedProjectRoot;
  return isEmptyFolder(folder) ? null : slugifyProjectName(path.basename(folder));
}

function getScopeRoot(scope, projectRoot) {
  if (scope === "global") {
    return getGlobalRoot();
  }

  if (scope === "project") {
    const slug = getProjectSlug(projectRoot);
    return slug ? path.join(getGlobalRoot(), "projects", slug) : getGlobalRoot();
  }

  throw new Error(`Unsupported scope: ${scope}`);
}

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required.`);
  }

  return value.trim();
}

function normalizeRelativePath(value) {
  const candidate = requireNonEmptyString(value, "path");
  const normalized = path.posix.normalize(candidate.replace(/^\/+/, ""));

  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("path must be a safe relative path.");
  }

  if (normalized.split("/").includes(".git")) {
    throw new Error("path must not target git internals.");
  }
  if (normalized.split("/").includes(LAGOON_LOCK_DIRECTORY)) {
    throw new Error("path must not target the Lagoon sync lock.");
  }

  return normalized;
}

function resolveScopedPath(scope, relativePath, projectRoot) {
  const root = getScopeRoot(scope, projectRoot);
  const normalizedPath = normalizeRelativePath(relativePath);
  const absolutePath = path.resolve(root, normalizedPath);
  const allowedPrefix = `${root}${path.sep}`;

  if (absolutePath !== root && !absolutePath.startsWith(allowedPrefix)) {
    throw new Error("path escapes the memory root.");
  }

  return {
    root,
    path: normalizedPath,
    absolutePath: assertRealPathInLagoon(absolutePath),
  };
}

// The lexical check above cannot see symlinks: a link inside the Lagoon may point anywhere.
// Resolve the real location (of the longest existing part, for files not created yet) and
// require it to stay inside the real Lagoon root, which may itself be a symlink.
const SYMLINK_ESCAPE = "path escapes the memory root through a symbolic link.";

function isRealPathInLagoon(absolutePath) {
  const lagoon = realpathExisting(getGlobalRoot());
  const real = realpathExisting(absolutePath);
  return real === lagoon || real.startsWith(`${lagoon}${path.sep}`);
}

function assertRealPathInLagoon(absolutePath) {
  if (!isRealPathInLagoon(absolutePath)) {
    throw new Error(SYMLINK_ESCAPE);
  }

  return absolutePath;
}

function assertPathInScope(scopeRoot, targetPath) {
  const absolutePath = path.resolve(targetPath);
  const allowedPrefix = `${scopeRoot}${path.sep}`;

  if (absolutePath !== scopeRoot && !absolutePath.startsWith(allowedPrefix)) {
    throw new Error("path escapes the memory root.");
  }

  return absolutePath;
}

async function readFileIfExists(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

async function statIfExists(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

function ensureTrailingNewline(content) {
  return content.endsWith("\n") ? content : `${content}\n`;
}

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenizeSearchText(value) {
  const normalized = normalizeSearchText(value);
  return normalized ? normalized.split(/\s+/).filter(Boolean) : [];
}

function normalizeKeyword(value) {
  return tokenizeSearchText(value).join("-");
}

function normalizeKeywordList(keywords) {
  const values = Array.isArray(keywords) ? keywords : [];
  return [...new Set(values.map(normalizeKeyword).filter(Boolean))];
}

function splitInlineKeywordValues(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function hasKeywordsSection(content) {
  return content.split(/\r?\n/).some((line) => /^(?:Keywords|Cues):\s*/i.test(line.trim()));
}

function formatKeywordsSection(keywords) {
  const normalizedKeywords = normalizeKeywordList(keywords);

  if (!normalizedKeywords.length) {
    return "";
  }

  // Wiki links let Obsidian-style graph views group events by keyword.
  return ["Keywords:", ...normalizedKeywords.map((keyword) => `- [[${keyword}]]`)].join("\n");
}

function normalizeAgentName(value) {
  const raw = String(value || "").trim().toLowerCase();

  if (!raw) {
    return null;
  }

  const withoutVersion = raw.replace(/\/.*$/, "").replace(/\s+v?\d+(\.\d+)*$/i, "").trim();
  const compact = withoutVersion.replace(/_/g, "-");

  if (AGENT_NAME_ALIASES[compact]) {
    return AGENT_NAME_ALIASES[compact];
  }

  if (AGENT_NAME_ALIASES[withoutVersion]) {
    return AGENT_NAME_ALIASES[withoutVersion];
  }

  const firstToken = compact.split(/[\s/]+/).filter(Boolean)[0];

  if (firstToken && AGENT_NAME_ALIASES[firstToken]) {
    return AGENT_NAME_ALIASES[firstToken];
  }

  const slug = normalizeKeyword(compact);

  return slug || null;
}

function detectAgentFromEnvironment() {
  if (process.env.CLAUDE_CODE || process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) {
    return "claude";
  }

  if (process.env.CODEX_HOME || process.env.CODEX_CI || process.env.OPENAI_CODEX) {
    return "codex";
  }

  if (process.env.CURSOR_TRACE_ID || process.env.CURSOR_AGENT || process.env.CURSOR_SESSION_ID) {
    return "cursor";
  }

  if (process.env.GROK_HOME || process.env.GROK_BUILD || process.env.XAI_GROK) {
    return "grok";
  }

  return null;
}

function resolveWriteAttribution({ agent, session, clientName } = {}) {
  const resolvedAgent =
    normalizeAgentName(agent) ||
    normalizeAgentName(process.env.HIPPOCAMP_AGENT) ||
    normalizeAgentName(clientName) ||
    detectAgentFromEnvironment();

  const envSession = String(process.env.HIPPOCAMP_SESSION || "").trim();
  const resolvedSession = String(session || "").trim() || envSession || PROCESS_SESSION_ID;

  return {
    agent: resolvedAgent || null,
    session: resolvedSession || null,
  };
}

function formatAttributionSection({ agent, session } = {}) {
  const lines = [];

  if (agent) {
    lines.push(`Agent: ${agent}`);
  }

  if (session) {
    lines.push(`Session: ${session}`);
  }

  return lines.join("\n");
}

function extractAttributionFromEventLines(lines) {
  let agent = null;
  let session = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      if (agent || session) {
        break;
      }

      continue;
    }

    const agentMatch = trimmed.match(/^Agent:\s*(.+)$/i);

    if (agentMatch) {
      agent = normalizeAgentName(agentMatch[1]) || agentMatch[1].trim();
      continue;
    }

    const sessionMatch = trimmed.match(/^Session:\s*(.+)$/i);

    if (sessionMatch) {
      session = sessionMatch[1].trim();
      continue;
    }

    // Provenance lines sit at the top of the body; stop at keywords or free text.
    break;
  }

  return {
    agent: agent || null,
    session: session || null,
  };
}

async function ensureParentDirectory(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

async function runGit(args, cwd, { rawOutput = false, ...options } = {}) {
  try {
    const result = await execFileAsync("git", args, { cwd, ...options });
    return {
      ok: true,
      stdout: rawOutput ? result.stdout : result.stdout.trim(),
      stderr: result.stderr.trim(),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: error.stdout?.trim() || "",
      stderr: error.stderr?.trim() || error.message,
      code: error.code,
      timedOut: Boolean(options.timeout && error.killed),
    };
  }
}

function runNetworkGit(args, cwd, timeout = GIT_NETWORK_TIMEOUT_MS) {
  // Use existing credentials without opening a prompt in the agent session.
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    SSH_ASKPASS: "true",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
  };
  return runGit(args, cwd, { timeout, env });
}

async function getGitRepoRoot(startPath) {
  const result = await runGit(["rev-parse", "--show-toplevel"], startPath);

  if (!result.ok || !result.stdout) {
    return null;
  }

  return result.stdout;
}

// Resolve symlinks in a path whose last parts may not exist yet, so it compares with
// Git's top level, which Git always reports resolved (macOS /tmp is /private/tmp).
function realpathExisting(targetPath, depth = 0) {
  try {
    return fsSync.realpathSync(targetPath);
  } catch {
    // A dangling symlink still decides where a write would land: follow it to its target.
    const link = depth < 40 && fsSync.lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink();

    if (link) {
      return realpathExisting(path.resolve(path.dirname(targetPath), fsSync.readlinkSync(targetPath)), depth + 1);
    }

    const parent = path.dirname(targetPath);
    return parent === targetPath ? targetPath : path.join(realpathExisting(parent, depth), path.basename(targetPath));
  }
}

// The Lagoon's own repository, or null: a repository that only encloses the Lagoon (a code
// checkout, a home-directory repo) must never receive memory commits or pushes.
async function getLagoonRepo(repoCandidate = getGlobalRepoRoot()) {
  const repoRoot = await getGitRepoRoot(repoCandidate)
    || (!fsSync.existsSync(repoCandidate) ? findGitRootSync(realpathExisting(repoCandidate)) : null);

  if (!repoRoot) {
    return { repoCandidate, reason: "not_git_repo" };
  }

  if (realpathExisting(repoRoot) !== realpathExisting(repoCandidate)) {
    return { repoCandidate, repoRoot, reason: "lagoon_not_repo_root" };
  }

  return { repoCandidate, repoRoot };
}

async function withLagoonLock(action, { createRoot = false, root } = {}) {
  const repo = await getLagoonRepo(root);
  const lagoon = realpathExisting(repo.repoCandidate);
  let lockfilePath;
  if (repo.reason) {
    if (createRoot) {
      await fs.mkdir(lagoon, { recursive: true });
    } else if (!fsSync.existsSync(lagoon)) {
      return action(repo);
    }
    lockfilePath = path.join(lagoon, LAGOON_LOCK_DIRECTORY);
  } else {
    // Use the Git directory so different agents agree even when they use different temp directories.
    const gitDir = await runGit(["rev-parse", "--absolute-git-dir"], repo.repoRoot);
    if (!gitDir.ok) throw new Error(gitDir.stderr);
    lockfilePath = path.join(gitDir.stdout, "hippocamp-sync.lock");
  }
  const release = await lockfile.lock(lagoon, {
    realpath: false,
    lockfilePath,
    stale: 30_000,
    retries: { retries: 300, factor: 1, minTimeout: 100 },
  }).catch((error) => {
    if (error.code === "ELOCKED") {
      throw new Error("Another Hippocamp process is using this Lagoon. Retry when it finishes.", { cause: error });
    }
    throw error;
  });

  try {
    const blocked = repo.reason ? null : await getGitBlock(repo.repoRoot);
    return await action({ ...repo, blocked });
  } finally {
    await release();
  }
}

function assertLagoonWritable({ blocked }) {
  if (blocked) {
    const paths = blocked.conflictingPaths.length ? ` Conflicting files: ${blocked.conflictingPaths.join(", ")}.` : "";
    throw new Error(`Lagoon has an unfinished Git operation. Resolve it before writing memory.${paths}`);
  }
}

async function getConflictingPaths(repoRoot) {
  const result = await runGit(["ls-files", "--unmerged", "-z"], repoRoot);
  if (!result.ok) throw new Error(result.stderr);
  return [...new Set(result.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1)))];
}

async function getGitBlock(repoRoot) {
  const gitPaths = await runGit([
    "rev-parse", "--git-path", "rebase-merge", "--git-path", "rebase-apply", "--git-path", "MERGE_HEAD",
    "--git-path", "CHERRY_PICK_HEAD", "--git-path", "REVERT_HEAD", "--git-path", "sequencer",
  ], repoRoot);
  if (!gitPaths.ok) throw new Error(gitPaths.stderr);
  const conflictingPaths = await getConflictingPaths(repoRoot);
  if (conflictingPaths.length || gitPaths.stdout.split("\n").some((file) => fsSync.existsSync(path.resolve(repoRoot, file)))) {
    return { reason: "git_operation_in_progress", conflictingPaths };
  }
}

// Brings in memory pushed from other machines. Fast-forward only: local commits that have not
// been pushed yet are reconciled by the push path, never here. Offline or slow remotes are skipped.
async function pullMemory({ repoRoot, reason, blocked }) {
  if (reason) {
    return { pulled: false, reason };
  }

  if (blocked) return { pulled: false, ...blocked };

  const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repoRoot);

  if (!upstream.ok) {
    return { pulled: false, reason: "no_upstream" };
  }

  const result = await runNetworkGit(["pull", "--no-rebase", "--ff-only", "--no-autostash", "--quiet"], repoRoot);
  return result.ok ? { pulled: true } : { pulled: false, reason: "pull_failed", error: result.stderr };
}

function syncMemory(args) {
  return withLagoonLock((repo) => syncMemoryLocked(args, repo));
}

async function syncMemoryLocked({ scope, projectRoot, paths, message }, repo) {
  const { repoCandidate, repoRoot, reason, blocked } = repo;
  const scopeRoot = getScopeRoot(scope, projectRoot);

  if (reason) {
    return {
      attempted: false,
      skipped: true,
      reason,
      repoRoot: repoRoot || repoCandidate,
    };
  }

  if (blocked) return { attempted: false, skipped: true, ...blocked, repoRoot };

  const repoRelativePaths = paths.map((item) => {
    const relativePath =
      path
        .relative(
          realpathExisting(repoRoot),
          // Recheck after resolving: a symlink inside the Lagoon must not reach another scope.
          assertPathInScope(realpathExisting(scopeRoot), realpathExisting(assertPathInScope(scopeRoot, item))),
        )
        .split(path.sep)
        .join(path.posix.sep) || ".";

    if (relativePath === ".") {
      throw new Error("path must point to a memory file or directory inside the Lagoon root.");
    }

    if (relativePath.split("/").includes(".git")) {
      throw new Error("path must not target git internals.");
    }

    return relativePath;
  });

  const addResult = await runGit(["add", "--", ...repoRelativePaths], repoRoot);

  if (!addResult.ok) {
    throw new Error(addResult.stderr || "git add failed.");
  }

  const diffResult = await runGit(["diff", "--cached", "--name-only", "--", ...repoRelativePaths], repoRoot);

  if (!diffResult.ok) {
    throw new Error(diffResult.stderr || "git diff failed.");
  }

  if (!diffResult.stdout) {
    // Commits left behind by an earlier failed push still need to go up.
    const aheadResult = await runGit(["rev-list", "--count", "@{u}..HEAD"], repoRoot);

    if (!aheadResult.ok || aheadResult.stdout === "0") {
      // Nothing to send: an explicit sync still brings in what other machines pushed.
      return {
        attempted: true,
        skipped: true,
        reason: "no_changes_to_commit",
        repoRoot,
        pull: await pullMemory(repo),
      };
    }

    return pushToUpstream(repoRoot, { attempted: true, committed: false, repoRoot });
  }

  const commitResult = await runGit(["commit", "-m", message, "--", ...repoRelativePaths], repoRoot);

  if (!commitResult.ok) {
    throw new Error(commitResult.stderr || "git commit failed.");
  }

  return pushToUpstream(repoRoot, {
    attempted: true,
    committed: true,
    repoRoot,
    commitSummary: commitResult.stdout,
  });
}

async function pushToUpstream(repoRoot, result) {
  const upstreamResult = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repoRoot);

  if (!upstreamResult.ok) {
    return {
      ...result,
      pushed: false,
      reason: "no_upstream",
    };
  }

  let pushResult = await runNetworkGit(["push"], repoRoot, GIT_PUSH_TIMEOUT_MS);

  if (!pushResult.ok) {
    const pending = { ...result, pushed: false, pushError: pushResult.stderr };
    if (pushResult.timedOut) return { ...pending, reason: "push_timeout" };
    const fetch = await runNetworkGit(["fetch", "--quiet"], repoRoot);
    if (!fetch.ok) return { ...pending, reason: "fetch_failed", pullError: fetch.stderr };

    const behind = await runGit(["rev-list", "--count", "HEAD..@{u}"], repoRoot);
    if (!behind.ok || behind.stdout === "0") return { ...pending, reason: "push_failed" };

    const blocked = await getGitBlock(repoRoot);
    if (blocked) return { ...pending, ...blocked };

    const status = await runGit(["status", "--porcelain", "--untracked-files=no"], repoRoot);
    if (!status.ok) return { ...pending, reason: "git_status_failed", pullError: status.stderr };
    if (status.stdout) return { ...pending, reason: "dirty_worktree" };

    const rebase = await runGit([
      "-c", "rebase.updateRefs=false", "-c", "rerere.enabled=false", "rebase", "--no-autostash", "@{u}",
    ], repoRoot);
    if (!rebase.ok) {
      const conflictingPaths = await getConflictingPaths(repoRoot);
      const interrupted = await getGitBlock(repoRoot);
      if (interrupted) {
        const abort = await runGit(["rebase", "--abort"], repoRoot);
        if (!abort.ok) {
          return { ...pending, reason: "rebase_abort_failed", conflictingPaths, pullError: rebase.stderr, abortError: abort.stderr };
        }
      }
      return {
        ...pending,
        reason: conflictingPaths.length ? "rebase_conflict" : "pull_rebase_failed",
        conflictingPaths,
        pullError: rebase.stderr,
      };
    }

    pushResult = await runNetworkGit(["push"], repoRoot, GIT_PUSH_TIMEOUT_MS);

    if (!pushResult.ok) {
      return {
        ...result,
        pushed: false,
        reason: pushResult.timedOut ? "push_timeout" : "push_failed",
        pushError: pushResult.stderr,
      };
    }
  }

  return {
    ...result,
    pushed: true,
    pushSummary: pushResult.stdout || pushResult.stderr,
  };
}

async function getDefaultSyncPaths(scope, projectRoot) {
  const scopeRoot = getScopeRoot(scope, projectRoot);
  const defaultNames =
    scope === "project" ? [...DEFAULT_PROJECT_FILES, STATUS_FILE, "events"] : [...DEFAULT_GLOBAL_FILES, STATUS_FILE, "events", "projects"];
  const paths = [];

  for (const name of defaultNames) {
    const targetPath = path.join(scopeRoot, name);

    if (await statIfExists(targetPath)) {
      paths.push(targetPath);
    }
  }

  return paths;
}

async function listDirectoryEntries(scope, relativePath, projectRoot) {
  const root = getScopeRoot(scope, projectRoot);
  const targetPath =
    relativePath && relativePath !== "."
      ? resolveScopedPath(scope, relativePath, projectRoot).absolutePath
      : root;

  const directoryStats = await statIfExists(targetPath);

  if (!directoryStats) {
    return [];
  }

  if (!directoryStats.isDirectory()) {
    throw new Error("path must point to a directory.");
  }

  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  const relativeBase =
    targetPath === root ? "" : path.relative(root, targetPath).split(path.sep).join(path.posix.sep);

  return entries
    .filter((entry) => entry.name !== ".git" && entry.name !== LAGOON_LOCK_DIRECTORY)
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => ({
      name: entry.name,
      path: relativeBase ? path.posix.join(relativeBase, entry.name) : entry.name,
      type: entry.isDirectory() ? "dir" : "file",
    }));
}

async function walkMarkdownFiles(rootPath, currentPath = "") {
  const absolutePath = currentPath ? path.join(rootPath, currentPath) : rootPath;
  const stats = await statIfExists(absolutePath);

  if (!stats || !stats.isDirectory()) {
    return [];
  }

  const entries = await fs.readdir(absolutePath, { withFileTypes: true });
  const results = [];

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name === ".git") {
      continue;
    }

    const entryPath = currentPath ? path.posix.join(currentPath, entry.name) : entry.name;

    if (entry.isDirectory()) {
      results.push(...(await walkMarkdownFiles(rootPath, entryPath)));
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(entryPath);
    }
  }

  return results;
}

function parseEventHeading(line) {
  const heading = line.replace(/^##\s+/, "").trim();
  const match = heading.match(/^(\S+)(?:\s+[—-]\s+(.+))?$/);

  if (!match) {
    return {
      id: normalizeKeyword(heading) || heading,
      heading,
    };
  }

  return {
    id: match[1],
    heading: match[2]?.trim() || heading,
  };
}

function extractKeywordsFromEventLines(lines) {
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].trim().match(/^(?:Keywords|Cues):\s*(.*)$/i);

    if (!match) {
      continue;
    }

    const keywords = splitInlineKeywordValues(match[1]);

    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      const bullet = line.match(/^\s*-\s+(.+?)\s*$/);

      if (bullet) {
        keywords.push(bullet[1]);
        continue;
      }

      if (!line.trim()) {
        continue;
      }

      break;
    }

    return normalizeKeywordList(keywords);
  }

  return [];
}

function parseEventBlocks(content) {
  const lines = content.split(/\r?\n/);
  const headingIndexes = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) {
      headingIndexes.push(index);
    }
  }

  return headingIndexes.map((startIndex, index) => {
    const endIndex = headingIndexes[index + 1] ?? lines.length;
    const blockLines = lines.slice(startIndex, endIndex);
    const heading = parseEventHeading(blockLines[0]);
    const bodyLines = blockLines.slice(1);
    const attribution = extractAttributionFromEventLines(bodyLines);

    return {
      id: heading.id,
      heading: heading.heading,
      agent: attribution.agent,
      session: attribution.session,
      keywords: extractKeywordsFromEventLines(bodyLines),
      content: blockLines.join("\n").trim(),
      body: bodyLines.join("\n").trim(),
      startLine: startIndex + 1,
    };
  });
}

// Older events used a "Cues:" header, inline comma lists, or plain bullets. Rewrite them in the
// format append_event writes now: a "Keywords:" header and one [[wiki link]] bullet per keyword.
// Only clear keyword bullets change: short, no spaces or backticks, before the first other line.
function linkKeywordsInEventContent(content) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const output = [];
  let inKeywords = false;

  for (const line of lines) {
    const header = line.match(/^(\s*)(?:Keywords|Cues):\s*(.*?)\s*$/i);

    if (header) {
      const inline = normalizeKeywordList(splitInlineKeywordValues(header[2]));
      output.push(`${header[1]}Keywords:`, ...inline.map((keyword) => `${header[1]}- [[${keyword}]]`));
      inKeywords = true;
      continue;
    }

    const bullet = inKeywords && line.match(/^(\s*-\s+)(.+?)\s*$/);

    if (!bullet) {
      inKeywords = false;
      output.push(line);
      continue;
    }

    const value = bullet[2];
    const keyword = normalizeKeyword(value);
    const plain = !value.startsWith("[[") && value.length <= 60 && !/[\s`]/.test(value);
    output.push(plain && keyword ? `${bullet[1]}[[${keyword}]]` : line);
  }

  const linked = output.join(eol);
  const sameKeywords = (text) => JSON.stringify(parseEventBlocks(text).map((event) => event.keywords));

  // Never change what search reads: keep the file as it is if any keyword would differ.
  return linked !== content && sameKeywords(linked) === sameKeywords(content) ? linked : content;
}

// Link keywords in every event file under the Lagoon root, except paths `skip` returns true for.
// Reads every file before writing any. Returns the changed paths, relative to the root.
async function linkEventKeywords(globalRoot, skip = () => false) {
  const rewrites = [];

  for (const relativePath of await walkMarkdownFiles(globalRoot)) {
    if (!/(?:^|\/)events\/\d{4}-\d{2}-\d{2}\.md$/.test(relativePath) || skip(relativePath)) {
      continue;
    }

    const absolutePath = path.join(globalRoot, relativePath);
    const content = await fs.readFile(absolutePath, "utf8");
    const linked = linkKeywordsInEventContent(content);

    if (linked !== content) {
      rewrites.push({ relativePath, absolutePath, linked });
    }
  }

  for (const rewrite of rewrites) {
    await fs.writeFile(rewrite.absolutePath, rewrite.linked);
  }

  return rewrites.map((rewrite) => rewrite.relativePath);
}

function buildEventIndex(markdownContent, markdownPath) {
  return {
    version: EVENT_INDEX_VERSION,
    path: path.posix.basename(markdownPath),
    events: parseEventBlocks(markdownContent).map((event) => {
      const entry = {
        id: event.id,
        heading: event.heading,
        keywords: event.keywords,
      };

      if (event.agent) {
        entry.agent = event.agent;
      }

      if (event.session) {
        entry.session = event.session;
      }

      return entry;
    }),
  };
}

async function writeEventIndex(markdownPath, markdownRelativePath) {
  const content = (await readFileIfExists(markdownPath)) || "";
  const indexPath = markdownPath.replace(/\.md$/, ".index.json");
  const index = buildEventIndex(content, markdownRelativePath);

  await fs.writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");

  return indexPath;
}

function createQueryInfo(query) {
  const original = requireNonEmptyString(query, "query");
  const tokens = tokenizeSearchText(original);

  return {
    original,
    normalized: tokens.join(" "),
    keyword: tokens.join("-"),
    tokens,
    datePrefixes: queryDatePrefixes(original),
  };
}

function stripPlural(value) {
  return value.length > 3 && value.endsWith("s") ? value.slice(0, -1) : value;
}

function editDistance(left, right) {
  if (left === right) {
    return 0;
  }

  if (!left.length) {
    return right.length;
  }

  if (!right.length) {
    return left.length;
  }

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];

    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      const insertion = current[rightIndex] + 1;
      const deletion = previous[rightIndex + 1] + 1;
      const substitution = previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1);
      current.push(Math.min(insertion, deletion, substitution));
    }

    previous = current;
  }

  return previous[right.length];
}

function tokenSimilarity(left, right) {
  if (!left || !right) {
    return 0;
  }

  const normalizedLeft = stripPlural(left);
  const normalizedRight = stripPlural(right);

  if (normalizedLeft === normalizedRight) {
    return 1;
  }

  if (
    (normalizedLeft.length >= 4 && normalizedRight.includes(normalizedLeft)) ||
    (normalizedRight.length >= 4 && normalizedLeft.includes(normalizedRight))
  ) {
    return 0.9;
  }

  const maxLength = Math.max(normalizedLeft.length, normalizedRight.length);

  if (maxLength < 4) {
    return 0;
  }

  return 1 - editDistance(normalizedLeft, normalizedRight) / maxLength;
}

function scoreSearchValues(queryInfo, values) {
  const normalizedValues = values
    .map((value) => normalizeSearchText(value))
    .filter(Boolean);

  if (!queryInfo.tokens.length || !normalizedValues.length) {
    return 0;
  }

  const phraseScore = normalizedValues.reduce((bestScore, value) => {
    if (value === queryInfo.normalized || value.replace(/\s+/g, "-") === queryInfo.keyword) {
      return Math.max(bestScore, 1);
    }

    if (queryInfo.normalized && value.includes(queryInfo.normalized)) {
      return Math.max(bestScore, 0.92);
    }

    if (queryInfo.normalized && queryInfo.normalized.includes(value)) {
      return Math.max(bestScore, 0.82);
    }

    return bestScore;
  }, 0);

  const valueTokens = [...new Set(normalizedValues.flatMap((value) => value.split(/\s+/)))];
  let exactMatches = 0;
  let fuzzyMatches = 0;

  for (const queryToken of queryInfo.tokens) {
    const bestTokenScore = valueTokens.reduce(
      (bestScore, valueToken) => Math.max(bestScore, tokenSimilarity(queryToken, valueToken)),
      0,
    );

    if (bestTokenScore >= 1) {
      exactMatches += 1;
    }

    if (bestTokenScore >= 0.72) {
      fuzzyMatches += 1;
    }
  }

  const exactScore = (exactMatches / queryInfo.tokens.length) * 0.86;
  const fuzzyScore = (fuzzyMatches / queryInfo.tokens.length) * 0.7;

  return Math.max(phraseScore, exactScore, fuzzyScore);
}

// Split a paragraph over the excerpt limit into whole-sentence chunks so a
// long matching paragraph is still searchable without cropping mid-sentence.
function splitOversizedBlock(block) {
  if (block.length <= SEARCH_EXCERPT_MAX_CHARS) {
    return [block];
  }

  const chunks = [];
  let current = "";

  for (const sentence of block.split(/(?<=[.!?])\s+|\n+/)) {
    const next = current ? `${current} ${sentence}` : sentence;

    if (next.length <= SEARCH_EXCERPT_MAX_CHARS) {
      current = next;
      continue;
    }

    if (current) {
      chunks.push(current);
    }

    current = sentence.length <= SEARCH_EXCERPT_MAX_CHARS ? sentence : "";
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function createSearchExcerpt(content, queryInfo) {
  const trimmed = content.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.length <= SEARCH_EXCERPT_MAX_CHARS) {
    return trimmed;
  }

  const blocks = trimmed
    .split(/\n\s*\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .filter((block) => !/^(?:Agent:|Session:|Keywords:|Cues:)\s*/i.test(block))
    .flatMap(splitOversizedBlock);

  if (!blocks.length) {
    return null;
  }

  const index = new MiniSearch({
    fields: ["text"],
    idField: "position",
    tokenize: tokenizeSearchText,
    processTerm: (term) => term,
  });

  index.addAll(blocks.map((text, position) => ({ position, text })));

  const picked = [];
  let length = 0;

  // Keep the best-matching paragraphs that fit the excerpt budget, in file order.
  const hits = index.search(queryInfo.normalized, { fuzzy: SEARCH_FUZZY_DISTANCE }).map((hit) => hit.id);

  // An event chosen by its date, keywords, or title may share no words with its paragraphs; then lead with the first ones.
  for (const id of hits.length ? hits : blocks.map((_, position) => position)) {
    const added = blocks[id].length + (picked.length ? 2 : 0);

    if (length + added > SEARCH_EXCERPT_MAX_CHARS) {
      continue;
    }

    picked.push(id);
    length += added;
  }

  return picked.length ? picked.sort((left, right) => left - right).map((id) => blocks[id]).join("\n\n") : null;
}

async function readMemoryFile({ scope, path: relativePath, projectRoot }) {
  const target = resolveScopedPath(scope, relativePath, projectRoot);
  const content = await readFileIfExists(target.absolutePath);

  return {
    scope,
    root: target.root,
    path: target.path,
    found: content !== null,
    content,
  };
}

function getDreamReviewMarker(content) {
  return [...content.matchAll(DREAM_REVIEW_MARKER)].at(-1)?.[1];
}

function formatDreamCurrentState(content, marker) {
  const body = content.replace(DREAM_REVIEW_MARKER, "").trim();
  return marker ? `${body}\n\n<!-- hippocamp-dream-through: ${marker} -->` : body;
}

function isProjectCurrentState(parts) {
  return parts[0] === "projects" && parts.length === 3 && parts[2] === "current_state.md";
}

function statusOwnerForPath(parts) {
  if (parts.length === 1 && parts[0] === STATUS_FILE) return "global";
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === STATUS_FILE) return "project:" + parts[1];
  return null;
}

function statusFileForOwner(owner) {
  const project = /^project:([a-z0-9._-]+)$/.exec(owner)?.[1];
  if (owner !== "global" && (!project || [".", "..", ".git"].includes(project))) throw new Error("Choose global or an explicit project owner for status.");
  const relative = project ? path.join("projects", project, STATUS_FILE) : STATUS_FILE;
  const file = assertRealPathInLagoon(path.join(getGlobalRoot(), relative));
  if (realpathExisting(file) !== path.join(realpathExisting(getGlobalRoot()), relative)) {
    throw new Error(owner + "/" + STATUS_FILE + " cannot point to another memory path.");
  }
  return file;
}

async function readMemoryStatus(owner) {
  const file = statusFileForOwner(owner);
  const content = await readFileIfExists(file);
  return { owner, file, content, data: isStatusDocument(content) ? parseStatus(content, owner) : null };
}

async function replaceMemoryFile(file, content) {
  if (content === null) {
    await fs.unlink(file);
    return;
  }
  await ensureParentDirectory(file);
  const stage = await fs.mkdtemp(path.join(path.dirname(file), ".status-"));
  try {
    const staged = path.join(stage, path.basename(file));
    const mode = (await statIfExists(file))?.mode;
    await fs.writeFile(staged, content, "utf8");
    if (mode !== undefined) await fs.chmod(staged, mode & 0o777);
    await fs.rename(staged, file);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

async function commitStatusMigration(repoRoot, changes, downgrade) {
  const paths = changes.map(({ relative }) => relative);
  const applied = [];
  let staged = false;
  try {
    for (const change of changes) {
      if (await readFileIfExists(change.file) !== change.previous) {
        throw new Error(change.relative + " changed during status migration.");
      }
      await replaceMemoryFile(change.file, change.next);
      applied.push(change);
    }
    staged = true;
    const add = await runGit(["add", "-A", "--", ...paths], repoRoot);
    if (!add.ok) throw new Error(add.stderr);
    const message = downgrade ? "hippocamp: export status for older clients" : "hippocamp: migrate legacy memory status";
    const commit = await runGit(["commit", "--only", "-m", message, "--", ...paths], repoRoot);
    if (!commit.ok) throw new Error(commit.stderr);
  } catch (error) {
    const rollback = await Promise.allSettled(applied.reverse().map(({ file, previous }) => replaceMemoryFile(file, previous)));
    const reset = staged ? await runGit(["reset", "-q", "HEAD", "--", ...paths], repoRoot) : { ok: true };
    if (!reset.ok || rollback.some(({ status }) => status === "rejected")) {
      throw new Error("Status migration failed and could not fully roll back. Inspect Git status. " + error.message, { cause: error });
    }
    throw error;
  }
}

async function migrateMemoryStatus({ root = getGlobalRoot(), downgrade = false } = {}) {
  return withLagoonLock(async (repo) => {
    if (repo.reason) throw new Error("Status migration requires its own Lagoon Git repo.");
    assertLagoonWritable(repo);
    const repoRoot = realpathExisting(repo.repoRoot);
    const head = await runGit(["rev-parse", "--verify", "HEAD"], repoRoot);
    if (!head.ok) return { changed: [], skipped: [], reason: "no_commit" };
    const [status, indexed] = await Promise.all([
      runGit(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], repoRoot, { rawOutput: true }),
      runGit(["ls-files", "-z"], repoRoot, { rawOutput: true }),
    ]);
    if (!status.ok || !indexed.ok) throw new Error(status.stderr || indexed.stderr);
    const dirty = new Set(status.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3)));
    const tracked = new Set(indexed.stdout.split("\0"));

    const projectsRoot = path.join(repoRoot, "projects");
    const entries = realpathExisting(projectsRoot) === projectsRoot
      ? await fs.readdir(projectsRoot, { withFileTypes: true }).catch((error) => {
          if (error.code === "ENOENT") return [];
          throw error;
        })
      : [];
    const projects = entries.filter((entry) => entry.isDirectory() && /^[a-z0-9._-]+$/.test(entry.name) && entry.name !== ".git");
    const scopes = [{ owner: "global", directory: "" }, ...projects.map(({ name }) => ({
      owner: "project:" + name, directory: "projects/" + name,
    }))];
    const result = { changed: [], skipped: [] };
    const changes = [];
    const at = new Date().toISOString();
    for (const { owner, directory } of scopes) {
      const legacyPath = directory ? "open_threads.md" : "open_loops.md";
      const names = { legacy: legacyPath, active: STATUS_FILE, archive: STATUS_ARCHIVE };
      try {
        const files = Object.entries(names).map(([key, name]) => {
          const relative = path.posix.join(directory, name);
          const file = path.join(repoRoot, relative);
          if (realpathExisting(file) !== file) throw new Error(relative + " is a symbolic link.");
          return { key, relative, file };
        });
        for (const file of files) file.previous = await readFileIfExists(file.file);
        const previous = Object.fromEntries(files.map(({ key, previous }) => [key, previous]));
        if ((downgrade && previous.active === null) || (!downgrade && isStatusDocument(previous.active) && previous.archive === null)) continue;
        const changed = files.find(({ relative }) => dirty.has(relative));
        if (changed) throw new Error(changed.relative + " has uncommitted changes.");
        const local = files.find(({ relative, previous }) => previous !== null && !tracked.has(relative));
        if (local) throw new Error(local.relative + " is outside Git history.");
        const next = statusMigration({ owner, legacyPath, ...previous, downgrade, at });
        if (!next) continue;
        const data = parseStatus(downgrade ? next.archive : next.active, owner);
        for (const file of files) {
          if (next[file.key] !== file.previous) changes.push({ ...file, next: next[file.key] });
        }
        result.changed.push({ owner, items: data.items.length, unclassified: data.unclassified.length });
      } catch (error) {
        result.skipped.push({ owner, reason: error.message });
      }
    }
    if (changes.length) await commitStatusMigration(repoRoot, changes, downgrade);
    return result;
  }, { root: path.resolve(expandHomePath(root)) });
}

async function checkMemoryStatus({ owner, now = new Date(), write = false, sync = true }) {
  return withLagoonLock(async (repo) => {
    const { file, data } = await readMemoryStatus(owner);
    if (!data) return { owner, found: false, applied: false, changes: [] };
    const review = reviewStatus(data, now);
    let syncResult;
    if (write) {
      assertLagoonWritable(repo);
      await replaceMemoryFile(file, formatStatus(review.data));
      if (sync) {
        syncResult = await syncMemoryLocked({
          scope: "global",
          paths: [file],
          message: "hippocamp: check memory status for " + owner,
        }, repo);
      }
    }
    return { owner, found: true, applied: write, checkedAt: review.data.lastCheckedAt, changes: review.changes, sync: syncResult };
  });
}

async function writeMemoryFile({ scope, path: relativePath, content, projectRoot, sync = true }) {
  const body = requireNonEmptyString(content, "content");

  return withLagoonLock(async (repo) => {
    assertLagoonWritable(repo);
    const target = resolveScopedPath(scope, relativePath, projectRoot);

    // Event logs are append-only in every scope, including a project's log reached from the global root.
    const fromGlobal = path.relative(getGlobalRoot(), target.absolutePath).split(path.sep);
    if (target.path === "events" || target.path.startsWith("events/") || fromGlobal[0] === "events" || (fromGlobal[0] === "projects" && fromGlobal[2] === "events")) {
      throw new Error("events/ is append-only. Use append_event with a title and keywords instead.");
    }

    const realFromGlobal = path.relative(realpathExisting(getGlobalRoot()), realpathExisting(target.absolutePath)).split(path.sep);
    let nextContent = body;
    if (isProjectCurrentState(fromGlobal) || isProjectCurrentState(realFromGlobal)) {
      // Read inside the write lock. An agent may have drafted its update before Dream advanced.
      const saved = await readFileIfExists(target.absolutePath);
      nextContent = formatDreamCurrentState(body, getDreamReviewMarker(saved ?? ""));
    }
    const statusOwner = statusOwnerForPath(fromGlobal);
    const realStatusOwner = statusOwnerForPath(realFromGlobal);
    nextContent = ensureTrailingNewline(nextContent);
    const previousStatusContent = statusOwner || realStatusOwner ? await readFileIfExists(target.absolutePath) : null;
    if ((statusOwner || realStatusOwner) && (isStatusDocument(previousStatusContent) || isStatusDocument(nextContent))) {
      if (statusOwner !== realStatusOwner) throw new Error("Status writes must use the owning path.");
      if (scope === "project" && (!getProjectSlug(projectRoot) || !isProjectRepository(projectRoot))) {
        throw new Error("Cannot identify the status owner. Choose a project repository or use its explicit projects/<slug>/status.md path. Use global scope deliberately for global status.");
      }
      const previous = await readMemoryStatus(statusOwner);
      if (previous.content !== null && !previous.data) throw new Error("status.md is an existing note. Rename it before adding tracked status.");
      const next = parseStatus(nextContent, statusOwner);
      validateStatusUpdate(previous.data, next);
      await replaceMemoryFile(previous.file, formatStatus(next));
      nextContent = formatStatus(next);
    } else {
      await ensureParentDirectory(target.absolutePath);
      await fs.writeFile(target.absolutePath, nextContent, "utf8");
    }

    const syncResult = sync
      ? await syncMemoryLocked({
          scope,
          projectRoot,
          paths: [target.absolutePath],
          message: `hippocamp: update ${scope} memory ${target.path}`,
        }, repo)
      : { attempted: false, skipped: true, reason: "sync_disabled" };
    return {
      scope,
      root: target.root,
      path: target.path,
      absolutePath: target.absolutePath,
      bytes: Buffer.byteLength(nextContent, "utf8"),
      sync: syncResult,
    };
  }, { createRoot: true });
}

async function appendEvent({
  scope = "project",
  content,
  keywords,
  projectRoot,
  sync = true,
  title,
  date = new Date().toISOString().slice(0, 10),
  timestamp = new Date().toISOString(),
  agent,
  session,
  clientName,
}) {
  const body = requireNonEmptyString(content, "content");
  const attribution = resolveWriteAttribution({ agent, session, clientName });
  const normalizedKeywords = normalizeKeywordList(keywords);
  const bodyWithKeywords =
    normalizedKeywords.length && !hasKeywordsSection(body)
      ? `${formatKeywordsSection(normalizedKeywords)}\n\n${body.trim()}`
      : body.trim();
  const attributionSection = formatAttributionSection(attribution);
  const eventBody = attributionSection ? `${attributionSection}\n\n${bodyWithKeywords}` : bodyWithKeywords;
  const relativePath = `events/${date}.md`;

  return withLagoonLock(async (repo) => {
    assertLagoonWritable(repo);
    const target = resolveScopedPath(scope, relativePath, projectRoot);
    await ensureParentDirectory(target.absolutePath);
    const existing = await readFileIfExists(target.absolutePath);
    const takenIds = new Set(parseEventBlocks(existing || "").map((event) => event.id));

    // The timestamp is the event id, and search matches index entries to blocks by id.
    while (takenIds.has(timestamp) && !Number.isNaN(Date.parse(timestamp))) {
      timestamp = new Date(Date.parse(timestamp) + 1).toISOString();
    }

    const heading = title ? `## ${timestamp} — ${title.trim()}` : `## ${timestamp}`;
    const block = `${heading}\n\n${eventBody}\n`;
    const nextContent = existing?.trim()
      ? `${existing.trimEnd()}\n\n${block.trimEnd()}\n`
      : `# Events — ${date}\n\n${block.trimEnd()}\n`;

    await fs.writeFile(target.absolutePath, nextContent, "utf8");

    const indexPath = await writeEventIndex(target.absolutePath, target.path);
    const syncResult = sync
      ? await syncMemoryLocked({
          scope,
          projectRoot,
          paths: [target.absolutePath, indexPath],
          message: `hippocamp: append ${scope} event ${date}`,
        }, repo)
      : { attempted: false, skipped: true, reason: "sync_disabled" };

    const parsed = parseEventBlocks(block)[0];
    return {
      scope,
      root: target.root,
      path: target.path,
      timestamp,
      title: title?.trim() || null,
      agent: parsed?.agent || attribution.agent,
      session: parsed?.session || attribution.session,
      keywords: parsed?.keywords || [],
      indexPath,
      sync: syncResult,
    };
  }, { createRoot: true });
}

async function readJsonFileIfExists(filePath) {
  const content = await readFileIfExists(filePath);

  if (content === null) {
    return null;
  }

  return JSON.parse(content);
}

async function listEventFiles(root) {
  const eventsDir = path.join(root, "events");
  const stats = await statIfExists(eventsDir);

  if (!stats || !stats.isDirectory()) {
    return {
      eventsDir,
      indexes: [],
      markdownFiles: [],
    };
  }

  // A linked events folder that leads outside the Lagoon is not memory.
  const entries = isRealPathInLagoon(eventsDir) ? await fs.readdir(eventsDir, { withFileTypes: true }) : [];
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left));

  return {
    eventsDir,
    indexes: files.filter((name) => name.endsWith(".index.json")),
    markdownFiles: files.filter((name) => name.endsWith(".md")),
  };
}

async function collectEventDocuments({ scope, eventFiles }) {
  const documents = [];

  for (const indexName of eventFiles.indexes) {
    const indexPath = path.join(eventFiles.eventsDir, indexName);
    let index;

    try {
      index = await readJsonFileIfExists(indexPath);
    } catch {
      index = null;
    }

    // The log always sits next to its index; a path field inside the index is never trusted.
    const markdownName = indexName.replace(/\.index\.json$/, ".md");

    if (!index || !Array.isArray(index.events)) {
      continue;
    }

    const markdownPath = path.join(eventFiles.eventsDir, markdownName);
    const content = isRealPathInLagoon(markdownPath) ? await readFileIfExists(markdownPath) : null;
    const blocks = new Map();

    for (const block of parseEventBlocks(content || "")) {
      if (!blocks.has(block.id)) {
        blocks.set(block.id, block);
      }
    }

    for (const event of index.events) {
      const block = blocks.get(event.id);

      if (!block) {
        continue;
      }

      documents.push({
        scope,
        path: `events/${markdownName}`,
        id: event.id,
        heading: event.heading,
        keywords: normalizeKeywordList(event.keywords || event.cues),
        body: block.body,
      });
    }
  }

  return {
    scannedFiles: eventFiles.indexes.length,
    documents,
  };
}

// Dream reads a bounded chronological batch from indexes, then opens only the
// referenced days. Unindexed logs are never used as a fallback.
async function readRecentEvents({ projectRoot, after, before = new Date().toISOString(), maxResults = 20 }) {
  const root = getScopeRoot("project", projectRoot);
  const eventFiles = await listEventFiles(root);
  const candidates = [];

  for (const name of eventFiles.indexes) {
    if (!/^\d{4}-\d{2}-\d{2}\.index\.json$/.test(name) || name.slice(0, 10) < after.slice(0, 10)) {
      continue;
    }
    let index;
    try {
      index = await readJsonFileIfExists(path.join(eventFiles.eventsDir, name));
    } catch {
      continue;
    }
    for (const event of Array.isArray(index?.events) ? index.events : []) {
      if (typeof event?.id === "string" && Number.isFinite(Date.parse(event.id)) && event.id > after && event.id <= before) {
        candidates.push({ id: event.id, path: `events/${name.replace(/\.index\.json$/, ".md")}` });
      }
    }
  }

  candidates.sort((left, right) => left.id.localeCompare(right.id));
  const days = new Map();
  const results = [];
  for (const candidate of candidates) {
    if (results.length >= maxResults) break;
    if (!days.has(candidate.path)) {
      // A log linked outside the Lagoon is skipped, like in search, instead of failing the whole read.
      const target = (() => {
        try {
          return resolveScopedPath("project", candidate.path, projectRoot);
        } catch (error) {
          if (error.message === SYMLINK_ESCAPE) return null;
          throw error;
        }
      })();
      const content = target ? await readFileIfExists(target.absolutePath) : null;
      days.set(candidate.path, new Map(parseEventBlocks(content || "").map((block) => [block.id, block])));
    }
    const block = days.get(candidate.path).get(candidate.id);
    if (!block) continue;
    const snippet = createSearchExcerpt(block.body, createQueryInfo(block.heading || candidate.id));
    if (!snippet) continue;
    results.push({ ...candidate, heading: block.heading, snippet });
  }
  return results;
}

async function listCuratedMarkdownFiles(scope, root) {
  const markdownFiles = await walkMarkdownFiles(root);
  const hasStatus = markdownFiles.includes(STATUS_FILE) && isStatusDocument(await readFileIfExists(path.join(root, STATUS_FILE)));

  return markdownFiles.filter(
    (relativePath) =>
      !relativePath.startsWith("events/") && (!hasStatus || relativePath !== STATUS_FILE)
      && (scope !== "global" || !relativePath.startsWith("projects/")),
  );
}

async function collectMarkdownDocuments({ scope, root, curatedFiles, status }) {
  const documents = [];
  const legacyPath = scope === "global" ? "open_loops.md" : "open_threads.md";

  for (const relativePath of curatedFiles) {
    const content = await fs.readFile(path.join(root, relativePath), "utf8");
    documents.push({
      scope,
      path: relativePath,
      body: relativePath === legacyPath ? showImportedStatusInSearch(content, status) : content,
    });
  }

  return {
    scannedFiles: documents.length,
    documents,
  };
}

const MONTH_NAMES = "january february march april may june july august september october november december".split(" ");

// Search word for a UTC day ("2026-08-05" -> "d20260805") or month ("2026-08" -> "august").
// A day is one exact word, so it never matches a neighbor day by typo tolerance.
function dateTerm(prefix) {
  return prefix.length === 10 ? `d${prefix.replace(/-/g, "")}` : MONTH_NAMES[Number(prefix.slice(5, 7)) - 1];
}

// Month and day words of an event's timestamp id.
function eventDateText(id) {
  return /^\d{4}-\d{2}-\d{2}T/.test(id || "") ? `${dateTerm(id.slice(0, 7))} ${dateTerm(id.slice(0, 10))}` : "";
}

// Dates a query asks for: YYYY-MM-DD dates and relative phrases, as UTC day
// ("2026-08-05") or month ("2026-08") prefixes of event ids. Weeks start on Monday.
function queryDatePrefixes(query, now = new Date()) {
  const text = query.toLowerCase();
  const prefixes = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]);
  const utc = (months, days) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, days)).toISOString();
  const addDays = (from, to) => {
    for (let offset = from; offset <= to; offset += 1) {
      prefixes.push(utc(0, now.getUTCDate() + offset).slice(0, 10));
    }
  };
  const addMonth = (offset) => prefixes.push(utc(offset, 1).slice(0, 7));
  const monday = -((now.getUTCDay() + 6) % 7);

  if (/\btoday\b/.test(text)) addDays(0, 0);
  if (/\byesterday\b/.test(text)) addDays(-1, -1);
  if (/\bthis week\b/.test(text)) addDays(monday, 0);
  if (/\blast week\b/.test(text)) addDays(monday - 7, monday - 1);
  if (/\bthis month\b/.test(text)) addMonth(0);
  if (/\blast month\b/.test(text)) addMonth(-1);

  return prefixes;
}

function buildSearchIndex(documents) {
  const index = new MiniSearch({
    fields: ["keywords", "heading", "body", "date"],
    idField: "position",
    tokenize: tokenizeSearchText,
    processTerm: (term) => term,
  });

  index.addAll(
    documents.map((document, position) => ({
      position,
      keywords: (document.keywords || []).join(" "),
      heading: document.heading || document.path,
      body: document.body,
      date: eventDateText(document.id),
    })),
  );

  return index;
}

function rankSearchDocuments(queryInfo, { index, documents }) {
  const { datePrefixes } = queryInfo;

  // A date the query asks for filters events to those dates. Undated files always pass.
  return index
    .search([queryInfo.normalized, ...datePrefixes.map(dateTerm)].join(" "), {
      boost: SEARCH_FIELD_BOOST,
      fuzzy: (term) => (/^d\d{8}$/.test(term) ? 0 : SEARCH_FUZZY_DISTANCE),
      filter: datePrefixes.length
        ? (hit) => !documents[hit.id].id || datePrefixes.some((prefix) => documents[hit.id].id.startsWith(prefix))
        : undefined,
    })
    .slice(0, SEARCH_CANDIDATE_LIMIT)
    .map((hit) => ({
      document: documents[hit.id],
      score: Math.round(hit.score * 100) / 100,
      terms: hit.terms,
    }));
}

// Same word in another form: a plural or longer form ("deploy", "deployments") or the same stem
// ("creating", "creation"). A typo-tolerant hit on a different word ("instinct", "instance",
// "content", "context") is not.
function sameWord(left, right) {
  const stem = (word) => word.replace(/(?:ments?|ings?|ions?|ers?|ed|es|s)$/, "");
  return tokenSimilarity(left, right) >= 0.9 || (stem(left).length >= 4 && stem(left) === stem(right));
}

// Share of the question's rare-word weight (IDF) that the best of the returned matches contains.
// A question whose rare words ("kubernetes", "namespace") appear in no memory gets a low share even
// when common words ("backend", "deploy") match, so search can return nothing instead of noise.
function rareWordCoverage(queryInfo, candidates, { index, documents }) {
  // Month names only rank (see eventDateText); they say when, not what.
  const words = [
    ...new Set(
      queryInfo.tokens.filter((token) => token.length > 2 && !QUESTION_STOPWORDS.has(token) && !MONTH_NAMES.includes(token)),
    ),
  ];

  if (!words.length) {
    return 1;
  }

  const weights = new Map(
    words.map((word) => [word, Math.log(1 + documents.length / (index.search(word, { fuzzy: 0 }).length + 0.5))]),
  );
  const total = words.reduce((sum, word) => sum + weights.get(word), 0);
  const coverage = ({ terms }) =>
    words.filter((word) => terms.some((term) => sameWord(word, term))).reduce((sum, word) => sum + weights.get(word), 0) /
    total;

  return Math.max(0, ...candidates.map(coverage));
}

function toSearchResult(queryInfo, { document, score }) {
  const snippet = createSearchExcerpt(document.body, queryInfo);

  if (!snippet) {
    return null;
  }

  if (!document.id) {
    return {
      scope: document.scope,
      path: document.path,
      score,
      match: scoreSearchValues(queryInfo, [document.path]) > 0 ? "path" : "body",
      snippet,
    };
  }

  const keywordScore = scoreSearchValues(queryInfo, document.keywords);
  const headingScore = scoreSearchValues(queryInfo, [document.heading || "", document.id]);

  return {
    scope: document.scope,
    path: document.path,
    id: document.id,
    heading: document.heading,
    keywords: document.keywords,
    score,
    match: keywordScore > 0 && keywordScore >= headingScore ? "keywords" : headingScore > 0 ? "heading" : "body",
    snippet,
  };
}

async function loadSearchIndex(scopes, projectRoot, views) {
  const sources = [];
  const signature = [];

  for (const scope of scopes) {
    const root = getScopeRoot(scope, projectRoot);
    const eventFiles = await listEventFiles(root);
    const curatedFiles = await listCuratedMarkdownFiles(scope, root);
    const filePaths = [
      ...[...eventFiles.indexes, ...eventFiles.markdownFiles].map((name) => path.join(eventFiles.eventsDir, name)),
      ...curatedFiles.map((relativePath) => path.join(root, relativePath)),
    ];

    for (const filePath of filePaths) {
      const stats = await statIfExists(filePath);
      signature.push(`${filePath}:${stats?.mtimeMs}:${stats?.size}`);
    }

    const status = views.get(scope)?.data;
    const imported = status?.items.filter(({ legacyLine }) => legacyLine)
      .map(({ legacyLine, status, title }) => ({ legacyLine, status, title }));
    if (imported?.length) signature.push(JSON.stringify(imported));
    sources.push({ scope, root, eventFiles, curatedFiles, status });
  }

  const cacheKey = sources.map((source) => `${source.scope}:${source.root}`).join("|");
  const cached = searchIndexCache.get(cacheKey);
  const signatureText = signature.join("\n");

  if (cached?.signature === signatureText) {
    return cached;
  }

  const documents = [];
  let scannedFiles = 0;

  for (const source of sources) {
    const eventDocuments = await collectEventDocuments(source);
    const markdownDocuments = await collectMarkdownDocuments(source);

    scannedFiles += eventDocuments.scannedFiles + markdownDocuments.scannedFiles;
    documents.push(...eventDocuments.documents, ...markdownDocuments.documents);
  }

  const loaded = {
    signature: signatureText,
    documents,
    scannedFiles,
    index: buildSearchIndex(documents),
  };

  searchIndexCache.delete(cacheKey);
  searchIndexCache.set(cacheKey, loaded);

  if (searchIndexCache.size > SEARCH_INDEX_CACHE_LIMIT) {
    searchIndexCache.delete(searchIndexCache.keys().next().value);
  }

  return loaded;
}

async function statusView(owner, conflictingFiles = new Set()) {
  try {
    if (conflictingFiles.has(realpathExisting(statusFileForOwner(owner)))) throw new Error("file has a Git conflict.");
    return await readMemoryStatus(owner);
  } catch (error) {
    return { owner, error: error.message };
  }
}

async function searchMemory({ query, scope = "both", projectRoot, maxResults = 5 }) {
  const queryInfo = createQueryInfo(query);
  const clampedMaxResults = Math.max(1, Math.min(Number(maxResults) || 5, 20));
  const hasProject = getProjectSlug(projectRoot) !== null;
  // Without a project, project scope is global memory; search it once, as global.
  const scopes = [
    ...new Set((scope === "both" ? ["global", "project"] : [scope]).map((name) => (name === "project" && !hasProject ? "global" : name))),
  ];
  const views = new Map(await Promise.all(scopes.map(async (scope) => {
    const owner = scope === "global" ? "global" : "project:" + getProjectSlug(projectRoot);
    return [scope, await statusView(owner)];
  })));
  const search = await loadSearchIndex(scopes, projectRoot, views);
  const results = [];

  const candidates = queryInfo.tokens.length && search.documents.length ? rankSearchDocuments(queryInfo, search) : [];
  // Dated questions skip the check: their date words describe time, not the topic.
  const related =
    queryInfo.datePrefixes.length > 0 ||
    rareWordCoverage(queryInfo, candidates.slice(0, clampedMaxResults), search) >= SEARCH_MIN_RARE_WORD_COVERAGE;

  if (related) {
    for (const candidate of candidates) {
      const result = toSearchResult(queryInfo, candidate);

      if (result) {
        results.push(result);
      }

      if (results.length >= clampedMaxResults) {
        break;
      }
    }
  }

  const statusMatches = [];
  const statusErrors = [];
  for (const [scope, view] of views) {
    const { owner } = view;
    if (view.error) statusErrors.push({ owner, error: view.error });
    if (!view.data && !view.error) continue;
    const items = (view.data?.items ?? []).map(({ id, title, status, eventIds, transitions }) => ({
      summary: { owner, id, title, status, asOf: transitions.at(-1).at }, eventIds,
    }));
    for (const result of results) {
      if (result.scope !== scope || !result.id) continue;
      result.historical = true;
      const linked = items.filter((item) => item.eventIds.includes(result.id));
      if (linked.length) result.statusMatches = linked.map((item) => item.summary);
    }
    const direct = items.find(({ summary }) => summary.id === queryInfo.original.trim().toLowerCase());
    if (direct) statusMatches.push(direct.summary);
  }

  return {
    query: queryInfo.original,
    scannedFiles: search.scannedFiles,
    results,
    ...(statusMatches.length ? { statusMatches } : {}),
    ...(statusErrors.length ? { statusErrors } : {}),
  };
}

const PACKAGE_VERSION = require("../package.json").version;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function isNewerVersion(candidate, current) {
  const parts = (version) => String(version).split("-")[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(candidate), parts(current)];

  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) {
      return (a[index] || 0) > (b[index] || 0);
    }
  }

  return false;
}

// Asks npm for the latest version at most once a day, outside the Lagoon, with a short timeout.
// It only reports: upgrading stays a user decision. Off under the Node test runner and with
// HIPPOCAMP_NO_UPDATE_CHECK=1. Any failure means no notice.
const updateChecksInFlight = new Map();

// Parallel wake-ups in one process share one lookup; separate processes may each fetch once.
function checkForUpdate(options = {}) {
  const key = options.cachePath || "default";

  if (!updateChecksInFlight.has(key)) {
    updateChecksInFlight.set(key, runUpdateCheck(options).finally(() => updateChecksInFlight.delete(key)));
  }

  return updateChecksInFlight.get(key);
}

async function runUpdateCheck({
  enabled = !process.env.HIPPOCAMP_NO_UPDATE_CHECK && !process.env.NODE_TEST_CONTEXT,
  currentVersion = PACKAGE_VERSION,
  cachePath = path.join(os.homedir(), ".hippocamp", "update-check.json"),
  fetchImpl = globalThis.fetch,
  now = Date.now(),
} = {}) {
  if (!enabled || typeof fetchImpl !== "function") {
    return null;
  }

  const cached = await readJsonFileIfExists(cachePath).catch(() => null);
  let latest = cached?.latest || null;

  if (!cached || !(now - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS)) {
    try {
      const response = await fetchImpl("https://registry.npmjs.org/hippocamp/latest", { signal: AbortSignal.timeout(2000) });
      latest = response.ok ? (await response.json()).version || null : null;
    } catch {
      latest = null;
    }

    // Failures are cached too, so an offline machine does not retry on every wake-up.
    await fs.mkdir(path.dirname(cachePath), { recursive: true }).catch(() => {});
    await fs.writeFile(cachePath, `${JSON.stringify({ checkedAt: now, latest })}\n`).catch(() => {});
  }

  return latest && isNewerVersion(latest, currentVersion) ? { current: currentVersion, latest } : null;
}

async function wakeUp({ projectRoot, checkUpdate = checkForUpdate } = {}) {
  const update = checkUpdate().catch(() => null);
  return withLagoonLock((repo) => wakeUpLocked(projectRoot, update, repo));
}

async function wakeUpLocked(projectRoot, updateTask, repo) {
  const pull = await pullMemory(repo);
  const update = await updateTask;
  const globalRoot = getScopeRoot("global", projectRoot);
  const resolvedProjectRoot = getProjectRoot(projectRoot);
  const projectSlug = getProjectSlug(projectRoot);
  const projectMemoryRoot = getScopeRoot("project", projectRoot);
  const globalFiles = [];
  const projectFiles = [];
  const missing = [];
  const conflictingFiles = new Set(
    (repo.blocked?.conflictingPaths || []).map((file) => path.join(repo.repoRoot, file)),
  );

  const statusViews = [];
  for (const owner of projectSlug ? ["global", "project:" + projectSlug] : ["global"]) {
    statusViews.push(await statusView(owner, conflictingFiles));
  }

  async function readWakeUpFile(scope, relativePath) {
    try {
      const target = resolveScopedPath(scope, relativePath, projectRoot);
      if (conflictingFiles.has(realpathExisting(target.absolutePath))) return null;
      const content = await readFileIfExists(target.absolutePath);
      if (relativePath === "open_loops.md" || relativePath === "open_threads.md") {
        const owner = scope === "global" ? "global" : "project:" + projectSlug;
        return omitImportedStatusLines(content, statusViews.find((view) => view.owner === owner)?.data);
      }
      return content;
    } catch (error) {
      if (error.message === SYMLINK_ESCAPE) return null;
      throw error;
    }
  }

  for (const relativePath of DEFAULT_GLOBAL_FILES) {
    const content = await readWakeUpFile("global", relativePath);
    if (content === null) {
      missing.push(`global:${relativePath}`);
      continue;
    }

    globalFiles.push({
      path: relativePath,
      content,
    });
  }

  for (const relativePath of projectSlug ? DEFAULT_PROJECT_FILES : []) {
    const content = await readWakeUpFile("project", relativePath);
    if (content === null) {
      missing.push(`project:${relativePath}`);
      continue;
    }

    projectFiles.push({
      path: relativePath,
      content,
    });
  }

  const sections = [
    "# Hippocamp Wake-Up",
    "",
    `Global root: ${globalRoot}`,
    `Project root: ${resolvedProjectRoot}`,
    `Project slug: ${projectSlug || "none (empty folder; project memory is global memory)"}`,
    `Project memory root: ${projectMemoryRoot}`,
  ];

  if (globalFiles.length) {
    sections.push("", "## Global Memory");

    for (const file of globalFiles) {
      sections.push("", `### ${file.path}`, "", file.content.trimEnd());
    }
  }

  if (projectFiles.length) {
    sections.push("", "## Project Memory");

    for (const file of projectFiles) {
      sections.push("", `### ${file.path}`, "", file.content.trimEnd());
    }
  }

  for (const view of statusViews) {
    const { owner } = view;
    if (view.error) sections.push("", "## Memory Status — " + owner, "", "Unavailable: " + view.error);
    else if (view.data) sections.push("", "## Memory Status — " + owner, "", renderStatus(view.data));
  }

  if (missing.length) {
    sections.push("", "## Missing Files", "", ...missing.map((item) => `- ${item}`));
  }

  if (update) {
    sections.push("", "## Update", "", `Hippocamp ${update.latest} is available (installed ${update.current}). Tell the user once, and ask the user before running \`npx hippocamp@latest upgrade\` from outside the Hippocamp repo; agents load it after a restart.`);
  }

  return {
    globalRoot,
    projectRoot: resolvedProjectRoot,
    projectSlug,
    projectMemoryRoot,
    missing,
    globalFiles: globalFiles.map((file) => file.path),
    projectFiles: projectFiles.map((file) => file.path),
    pull,
    update,
    text: `${sections.join("\n").trim()}\n`,
  };
}

module.exports = {
  checkForUpdate,
  assertRealPathInLagoon,
  getGlobalRepoRoot,
  getGlobalRoot,
  getProjectRoot,
  getProjectSlug,
  isProjectRepository,
  getScopeRoot,
  getDreamReviewMarker,
  formatDreamCurrentState,
  withLagoonLock,
  assertLagoonWritable,
  readMemoryFile,
  writeMemoryFile,
  readMemoryStatus,
  checkMemoryStatus,
  migrateMemoryStatus,
  appendEvent,
  linkEventKeywords,
  listDirectoryEntries,
  searchMemory,
  readRecentEvents,
  syncMemory,
  getDefaultSyncPaths,
  wakeUp,
  resolveWriteAttribution,
  PROCESS_SESSION_ID,
};
