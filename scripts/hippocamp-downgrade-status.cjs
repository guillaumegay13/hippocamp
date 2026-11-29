#!/usr/bin/env node

const path = require("node:path");
const { migrateMemoryStatus } = require("./hippocamp-memory.cjs");

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: hippocamp downgrade-status [--global-root PATH]");
    console.log("Commit a local export of current status into legacy wake-up files before installing an older package.");
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== "--global-root" || args[1].startsWith("--"))) {
    throw new Error("Use --global-root PATH or --help.");
  }
  const result = await migrateMemoryStatus({ root: args[1] ? path.resolve(args[1]) : undefined, downgrade: true });
  console.log(JSON.stringify(result, null, 2));
  if (result.skipped.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Hippocamp status export failed: " + error.message);
  process.exitCode = 1;
});
