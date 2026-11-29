#!/usr/bin/env node

const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const memory = require("./hippocamp-memory.cjs");

const MAX_TOP_K = 20;
const DEFAULT_CASES = "evals/retrieval-cases.json";

function printHelp() {
  console.log(`Hippocamp Lagoon eval

Read-only retrieval check against your real Lagoon. No model or API key is used.
Each case names a project, a query, and the event ids that answer it.
An empty expect list means no memory should be returned.

Usage:
  npm run eval:lagoon -- [--cases PATH] [--top-k K]

Options:
  --scope S     project, global, or both. Default: project.
  --cases PATH  Cases JSON. Default: <Lagoon root>/${DEFAULT_CASES}
  --top-k K     Results retrieved per query, at most ${MAX_TOP_K}. Default: 5
  --help        Show this help

Cases file:
  { "cases": [ { "project": "<slug>", "query": "...", "expect": ["<event id>"] } ] }
`);
}

function parseArgs(argv) {
  const options = { cases: path.join(memory.getGlobalRoot(), DEFAULT_CASES), topK: 5, scope: "project", help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--help" || token === "-h") {
      options.help = true;
    } else if (token === "--cases") {
      options.cases = argv[++index];
    } else if (token === "--scope") {
      options.scope = argv[++index];
      if (!["project", "global", "both"].includes(options.scope)) throw new Error("--scope must be project, global, or both.");
    } else if (token === "--top-k") {
      const number = Number(argv[++index]);

      if (!Number.isInteger(number) || number < 1 || number > MAX_TOP_K) {
        throw new Error(`--top-k must be an integer from 1 to ${MAX_TOP_K}.`);
      }

      options.topK = number;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return options;
}

async function evaluateLagoon(cases, { scope = "project", topK = 5 } = {}) {
  const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hippocamp-eval-lagoon-"));
  const rows = [];
  try {
    for (const item of cases) {
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(item.project))) {
        throw new Error("Invalid project slug: " + item.project);
      }
      // Leave this path nonexistent. A real empty folder would resolve to global memory.
      const projectRoot = path.join(sandboxRoot, item.project);
      const search = await memory.searchMemory({ query: item.query, scope, projectRoot, maxResults: topK });
      const rank = search.results.findIndex((result) => item.expect.includes(result.id)) + 1;
      const empty = !search.results.length && !search.statusMatches?.length;
      rows.push({
        project: item.project,
        query: item.query,
        expected: item.expect,
        observed: search.results.map(({ id, scope, path }) => ({ id, scope, path })),
        observedStatus: [...new Set([
          ...(search.statusMatches ?? []),
          ...search.results.flatMap((result) => result.statusMatches ?? []),
        ].map(({ id, status }) => id + " [" + status + "]"))],
        rank,
        passed: item.expect.length ? rank > 0 : empty,
        topScore: search.results[0]?.score ?? 0,
        snippetChars: search.results.reduce((sum, result) => sum + result.snippet.length, 0),
      });
    }
  } finally {
    await fs.rm(sandboxRoot, { recursive: true, force: true });
  }
  const answerable = rows.filter((row) => row.expected.length);
  const negative = rows.filter((row) => !row.expected.length);
  const sum = (values) => values.reduce((total, value) => total + value, 0);
  return {
    scope,
    topK,
    rows,
    answerable: answerable.length,
    hits: answerable.filter((row) => row.passed).length,
    mrr: sum(answerable.map((row) => row.rank ? 1 / row.rank : 0)) / Math.max(1, answerable.length),
    snippetChars: Math.round(sum(answerable.map((row) => row.snippetChars)) / Math.max(1, answerable.length)),
    negative: negative.length,
    empty: negative.filter((row) => row.passed).length,
  };
}

async function run(options) {
  if (!fsSync.existsSync(options.cases)) {
    throw new Error("Missing " + options.cases + ". Run with --help for the file format.");
  }
  const { cases } = JSON.parse(await fs.readFile(options.cases, "utf8"));
  const result = await evaluateLagoon(cases, options);
  const percent = (part, whole) => ((part / Math.max(whole, 1)) * 100).toFixed(1) + "%";
  for (const row of result.rows) {
    const expected = row.expected.length ? row.expected.join(" or ") : "no memory";
    const observed = row.rank ? "rank " + row.rank : [...row.observed.map((hit) => hit.id || hit.path), ...row.observedStatus].join(", ") || "no memory";
    console.log((row.passed ? "PASS" : "FAIL") + " [" + row.project + "] " + row.query + " | expected " + expected + " | observed " + observed);
  }
  console.log("\nLagoon retrieval, K=" + result.topK + ", " + result.rows.length + " cases, scope=" + result.scope);
  console.log("Answerable: " + result.hits + "/" + result.answerable + " hit (" + percent(result.hits, result.answerable)
    + "), MRR " + result.mrr.toFixed(3) + ", mean snippet context " + result.snippetChars + " chars");
  console.log("No expected memory: " + result.empty + "/" + result.negative + " empty ("
    + percent(result.empty, result.negative) + ")");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  await run(options);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { evaluateLagoon };
