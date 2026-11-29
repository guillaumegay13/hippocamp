#!/usr/bin/env node

const memory = require("./hippocamp-memory.cjs");

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: hippocamp status-check --owner global|project:<slug> [--write] [--no-sync]");
    console.log("Preview due reviews, or record them with --write. Schedule this before Dream for each opted-in owner.");
    return;
  }
  const ownerIndex = args.indexOf("--owner");
  const owner = ownerIndex < 0 ? null : args[ownerIndex + 1];
  const flags = args.filter((_, index) => ownerIndex < 0 || (index !== ownerIndex && index !== ownerIndex + 1));
  if (!owner || owner.startsWith("--") || flags.some((flag) => !["--write", "--no-sync"].includes(flag))) {
    throw new Error("Specify --owner global or --owner project:<slug>. See status-check --help.");
  }
  const result = await memory.checkMemoryStatus({
    owner,
    write: flags.includes("--write"),
    sync: !flags.includes("--no-sync"),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.sync && result.sync.pushed !== true && result.sync.reason !== "no_changes_to_commit") {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Hippocamp status check failed: " + error.message);
  process.exitCode = 1;
});
