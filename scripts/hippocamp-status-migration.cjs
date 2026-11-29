const { createHash } = require("node:crypto");
const { formatStatus, isStatusDocument, parseStatus } = require("./hippocamp-status.cjs");

const STATUS_ARCHIVE = "status.md.disabled";
const EXPORT_START = "<!-- hippocamp:legacy-status:start -->";
const EXPORT_END = "<!-- hippocamp:legacy-status:end -->";

function legacyBullets(content) {
  const bullets = [];
  let fence;
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (boundary) {
      const [, marker, rest] = boundary;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = undefined;
    } else if (!fence && /^[-+*] \S/.test(line)) {
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const following = lines[next] ?? "";
      const continuation = /^\s+\S/.test(following)
        || (next === index + 1 && following !== "" && !/^(?:[-+*] |#{1,6} |[`~]{3,})/.test(following));
      bullets.push({ text: line.trimEnd(), standalone: !continuation });
    }
  }
  return bullets;
}

function importLegacyStatus(owner, legacyPath, content, at) {
  const bullets = legacyBullets(content);
  if (!bullets.length) return null;
  const items = [];
  const counts = new Map();
  for (const { text } of bullets) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const { text: bullet, standalone } of bullets) {
    const match = /^[-+*] \[(open|blocked)\] (\S.*)$/.exec(bullet);
    if (!match || !standalone || counts.get(bullet) !== 1) continue;
    const [, status, title] = match;
    const id = "legacy-" + createHash("sha256").update(owner + "\n" + bullet).digest("hex").slice(0, 16);
    items.push({
      id, kind: "action", title, status, eventIds: [], legacyLine: bullet,
      transitions: [{
        from: null, to: status, at, reason: "Imported the explicit legacy status.", evidence: legacyPath,
      }],
    });
  }
  const unclassified = bullets.length === items.length ? [] : [{
    source: legacyPath,
    reason: "Legacy entries in this file still need explicit classification.",
  }];
  return { owner, lastCheckedAt: null, items, unclassified };
}

function exportedBlock(data, eol) {
  return [
    EXPORT_START,
    "## Memory status for older Hippocamp",
    "",
    ...data.items.filter(({ status }) => ["open", "blocked", "current", "needs review"].includes(status))
      .map(({ id, status, title }) => "- [" + status + "] " + title + " `" + id + "`"),
    ...data.unclassified.map(({ source, reason }) => "- [unclassified] " + source + " — " + reason),
    EXPORT_END,
  ].join(eol);
}

function legacyExport(data, legacy, legacyPath) {
  const eol = legacy?.includes("\r\n") ? "\r\n" : "\n";
  const base = legacy ?? (legacyPath === "open_loops.md" ? "# Open Loops" : "# Open Threads");
  const cleaned = omitImportedStatusLines(base, data);
  if (cleaned.includes(EXPORT_START) || cleaned.includes(EXPORT_END)) {
    throw new Error("Found a legacy status export while status.md is active.");
  }
  // Keep the remaining legacy prose outside the generated section. Re-upgrade restores the status records and removes that section.
  return cleaned + eol + eol + exportedBlock(data, eol) + eol;
}

function restoreLegacy(data, legacy) {
  const eol = legacy?.includes("\r\n") ? "\r\n" : "\n";
  const suffix = eol + eol + exportedBlock(data, eol) + eol;
  const start = legacy?.indexOf(suffix) ?? -1;
  if (start < 0 || legacy.indexOf(EXPORT_START) !== start + 2 * eol.length
    || legacy.indexOf(EXPORT_END) !== start + suffix.length - eol.length - EXPORT_END.length) {
    throw new Error("The older-client status section changed. Keep those edits and reconcile them with " + STATUS_ARCHIVE + ".");
  }
  return legacy.slice(0, start) + legacy.slice(start + suffix.length);
}

function mapImportedStatusLines(content, data, render) {
  const imported = new Map((data?.items ?? []).filter(({ legacyLine }) => legacyLine).map((item) => [item.legacyLine, item]));
  if (!imported.size || !content) return content;
  const standalone = new Set(legacyBullets(content).filter((bullet) => bullet.standalone).map((bullet) => bullet.text));
  const lines = content.match(/[^\n]*(?:\n|$)/g) ?? [];
  const counts = new Map();
  for (const line of lines) {
    const text = line.trimEnd();
    if (imported.has(text)) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  for (const bullet of imported.keys()) {
    if (counts.get(bullet) !== 1 || !standalone.has(bullet)) imported.delete(bullet);
  }
  return lines.map((line) => {
    const item = imported.get(line.trimEnd());
    return item ? render(item, line.match(/\r?\n$/)?.[0] ?? "") : line;
  }).join("");
}

function omitImportedStatusLines(content, data) {
  return mapImportedStatusLines(content, data, () => "");
}

function showImportedStatusInSearch(content, data) {
  return mapImportedStatusLines(content, data, ({ status, title }, eol) => "- [" + status + "] " + title + eol);
}

function statusMigration({ owner, legacyPath, legacy, active, archive, downgrade, at }) {
  if (active !== null && archive !== null) throw new Error("Both active and disabled status files exist.");
  if (active !== null && !isStatusDocument(active)) {
    if (downgrade) return null;
    throw new Error("status.md is an existing note. Rename that note to make room for tracked status.");
  }
  if (downgrade) {
    if (active === null) return null;
    const data = parseStatus(active, owner);
    return { active: null, archive: active, legacy: legacyExport(data, legacy, legacyPath) };
  }
  if (active !== null) return null;
  if (archive !== null) {
    const data = parseStatus(archive, owner);
    return { active: archive, archive: null, legacy: restoreLegacy(data, legacy) };
  }
  const data = legacy === null ? null : importLegacyStatus(owner, legacyPath, legacy, at);
  return data ? { active: formatStatus(data), archive, legacy } : null;
}

module.exports = { STATUS_ARCHIVE, statusMigration, omitImportedStatusLines, showImportedStatusInSearch };
