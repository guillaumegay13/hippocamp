#!/usr/bin/env node

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const nodePath = require("node:path");
const { z } = require("zod");
const memory = require("./hippocamp-memory.cjs");

const projectRootSchema = z
  .string()
  .optional()
  .refine((value) => !value || memory.isProjectRepository(value), {
    message: "projectRoot must be an existing directory inside a Git repository. Omit it to use the current project.",
  });

function toTextResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function printHelp() {
  console.log(`Hippocamp MCP server

Runs a local stdio MCP server for Hippocamp memory.

Environment:
  HIPPOCAMP_GLOBAL_ROOT   Local path to the Lagoon clone. Default: ~/.lagoon
  HIPPOCAMP_PROJECT_ROOT  Project root used to infer the current project slug. Default: current working directory
  HIPPOCAMP_AGENT         Optional agent label for event provenance. Usually set by installers.
  HIPPOCAMP_SESSION       Optional session id. Defaults to a process-lifetime mcp-XXXXXXXX id.

Tools:
  wake_up
  read_memory_file
  write_memory_file
  append_event
  list_memory_files
  search_memory
  sync_memory
`);
}

async function runSmoke() {
  const wake = await memory.wakeUp({});
  console.log(JSON.stringify(wake, null, 2));
}

async function main() {
  if (process.argv.includes("--help")) {
    printHelp();
    return;
  }

  if (process.argv.includes("--smoke")) {
    await runSmoke();
    return;
  }

  const server = new McpServer({
    name: "hippocamp",
    version: require("../package.json").version,
  });

  server.registerTool(
    "wake_up",
    {
      description:
        "Load the default global and project wake-up files. Use this at the start of a top-level task thread.",
      inputSchema: {
        projectRoot: projectRootSchema,
      },
    },
    async ({ projectRoot }) => toTextResult(await memory.wakeUp({ projectRoot })),
  );

  server.registerTool(
    "read_memory_file",
    {
      description: "Read one memory file from either global memory or the current project's memory folder.",
      inputSchema: {
        scope: z.enum(["global", "project"]),
        path: z.string(),
        projectRoot: projectRootSchema,
      },
    },
    async ({ scope, path, projectRoot }) =>
      toTextResult(await memory.readMemoryFile({ scope, path, projectRoot })),
  );

  server.registerTool(
    "write_memory_file",
    {
      description:
        "Create or overwrite one memory file. Use this for curated files like identity.md, current_state.md, or open_threads.md. Paths under events/ are rejected; use append_event. status.md requires a valid explicit owner and preserves recorded IDs and transitions.",
      inputSchema: {
        scope: z.enum(["global", "project"]),
        path: z.string(),
        content: z.string(),
        sync: z.boolean().optional(),
        projectRoot: projectRootSchema,
      },
    },
    async ({ scope, path, content, sync, projectRoot }) =>
      toTextResult(await memory.writeMemoryFile({ scope, path, content, projectRoot, sync })),
  );

  server.registerTool(
    "append_event",
    {
      description:
        "Append a dated event entry under events/YYYY-MM-DD.md and update the sibling keyword index. Requires a title and 1-8 short keywords for recall. Automatically stamps Agent/Session provenance when available. Store references to GitHub artifacts instead of copying their content.",
      inputSchema: {
        scope: z.enum(["global", "project"]).default("project"),
        title: z.string().trim().min(1),
        keywords: z.array(z.string().trim().min(1)).min(1).max(8),
        content: z.string(),
        sync: z.boolean().optional(),
        projectRoot: projectRootSchema,
      },
    },
    async ({ scope, title, keywords, content, sync, projectRoot }) => {
      const clientVersion = server.server?.getClientVersion?.();
      return toTextResult(
        await memory.appendEvent({
          scope,
          title,
          keywords,
          content,
          projectRoot,
          sync,
          clientName: clientVersion?.name,
        }),
      );
    },
  );

  server.registerTool(
    "list_memory_files",
    {
      description: "List files under global memory or the project memory folder.",
      inputSchema: {
        scope: z.enum(["global", "project"]),
        path: z.string().optional(),
        projectRoot: projectRootSchema,
      },
    },
    async ({ scope, path, projectRoot }) =>
      toTextResult({
        scope,
        root: memory.getScopeRoot(scope, projectRoot),
        items: await memory.listDirectoryEntries(scope, path || ".", projectRoot),
      }),
  );

  server.registerTool(
    "search_memory",
    {
      description:
        "Search task-specific memory. Returns no results when the question's distinctive words appear in no memory, unless the question names a date. Event search uses keyword indexes and returns only bounded coherent evidence; it does not scan unindexed event logs as a fallback. Event results carry their ISO timestamp as id; use it for when-questions. Scopes with tracked status mark event results as historical and include linked current status. An exact tracked ID can return status directly. A month name in the query favors events from that month. A YYYY-MM-DD date, today, yesterday, this/last week, or this/last month keeps only events from those dates (UTC); undated files still match. Default 5 results suits a single fact; ask for 10-20 when the question combines several past sessions (counts, totals, comparisons, timelines), and search again if results look incomplete.",
      inputSchema: {
        query: z.string(),
        scope: z.enum(["global", "project", "both"]).default("both"),
        maxResults: z.number().int().min(1).max(20).optional(),
        projectRoot: projectRootSchema,
      },
    },
    async ({ query, scope, maxResults, projectRoot }) =>
      toTextResult(await memory.searchMemory({ query, scope, maxResults, projectRoot })),
  );

  server.registerTool(
    "sync_memory",
    {
      description:
        "Commit and push memory changes through the dedicated Lagoon clone. Omitting path syncs the default memory paths.",
      inputSchema: {
        scope: z.enum(["global", "project"]),
        path: z.string().optional(),
        projectRoot: projectRootSchema,
        message: z.string().optional(),
      },
    },
    async ({ scope, path, projectRoot, message }) => {
      const scopeRoot = memory.getScopeRoot(scope, projectRoot);
      const targetPaths = path
        ? [nodePath.resolve(scopeRoot, path)]
        : await memory.getDefaultSyncPaths(scope, projectRoot);

      if (!targetPaths.length) {
        throw new Error("no memory paths found to sync.");
      }

      return toTextResult(
        await memory.syncMemory({
          scope,
          projectRoot,
          paths: targetPaths,
          message: message || `hippocamp: sync ${scope} memory`,
        }),
      );
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Hippocamp MCP server error:", error);
  process.exit(1);
});
