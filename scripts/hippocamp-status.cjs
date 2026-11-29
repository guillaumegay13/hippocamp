const { isDeepStrictEqual } = require("node:util");
const { z } = require("zod");

const STATUS_FILE = "status.md";
const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const date = z.iso.datetime();
const line = z.string().trim().min(1).regex(/^[^\r\n]+$/);
const states = {
  action: {
    open: ["blocked", "closed"],
    blocked: ["open", "closed"],
    closed: ["open"],
  },
  claim: {
    current: ["current", "needs review", "superseded"],
    "needs review": ["current", "superseded"],
    superseded: [],
  },
};
const transition = z.strictObject({
  from: line.nullable(),
  to: line,
  at: date,
  reason: line,
  evidence: line.optional(),
  outcome: z.enum(["completed", "cancelled"]).optional(),
});
const statusSchema = z.strictObject({
  owner: line,
  lastCheckedAt: date.nullable(),
  items: z.array(z.strictObject({
    id,
    kind: z.enum(["action", "claim"]),
    title: line,
    status: line,
    reviewAt: date.optional(),
    legacyLine: line.regex(/^[-+*] \[(open|blocked)\] /).optional(),
    eventIds: z.array(date),
    transitions: z.array(transition).min(1),
  })),
  unclassified: z.array(z.strictObject({ source: line, reason: line })),
});

function canTransition(kind, from, to) {
  return Object.hasOwn(states[kind], from) && states[kind][from].includes(to);
}

function isStatusDocument(content) {
  return /^# Memory Status(?:\r?\n|$)/.test(content ?? "");
}

function parseStatus(content, owner) {
  const header = /^# Memory Status\r?\n\r?\n```json\r?\n([\s\S]+)\r?\n```\s*$/;
  try {
    const match = content.match(header);
    if (!match) throw new Error("expected a Memory Status heading and a fenced JSON object.");
    const data = statusSchema.parse(JSON.parse(match[1]));
    if (data.owner !== owner) throw new Error("owner must be " + owner + ".");
    const seen = new Set();
    for (const item of data.items) {
      if (seen.has(item.id)) throw new Error("duplicate ID " + item.id + ".");
      seen.add(item.id);
      if (item.kind === "claim" && item.status === "current" && !item.reviewAt) {
        throw new Error(item.id + " requires reviewAt while current.");
      }
      if (item.kind === "action" && item.reviewAt) throw new Error(item.id + " is an action and cannot have reviewAt.");
      let previous = null;
      for (const change of item.transitions) {
        if (change.from !== (previous?.to ?? null) || !Object.hasOwn(states[item.kind], change.to)
          || (previous && (!canTransition(item.kind, change.from, change.to) || Date.parse(change.at) <= Date.parse(previous.at)))) {
          throw new Error(item.id + " has an invalid transition to " + change.to + " at " + change.at + ".");
        }
        if (item.kind === "claim" && change.to === "current" && !change.evidence) {
          throw new Error(item.id + " requires fresh evidence before moving to current.");
        }
        if (change.to === "closed") {
          if (!change.outcome || (change.outcome === "completed" && !change.evidence)) {
            throw new Error(item.id + " closure requires completion evidence or a cancellation decision.");
          }
        } else if (change.outcome) {
          throw new Error(item.id + " can only record an outcome on closure.");
        }
        if (change.from === "closed" && !change.evidence) {
          throw new Error(item.id + " reopening requires new evidence.");
        }
        previous = change;
      }
      if (previous.to !== item.status) throw new Error(item.id + " status disagrees with its last transition.");
    }
    return data;
  } catch (error) {
    throw new Error(owner + "/" + STATUS_FILE + ": " + error.message, { cause: error });
  }
}

function formatStatus(data) {
  return "# Memory Status\n\n```json\n" + JSON.stringify(data, null, 2) + "\n```\n";
}

function validateStatusUpdate(previous, next) {
  if ((previous?.lastCheckedAt ?? null) !== next.lastCheckedAt) {
    throw new Error("Only the status checker can set lastCheckedAt.");
  }
  const nextById = new Map(next.items.map((item) => [item.id, item]));
  for (const prior of previous?.items ?? []) {
    const item = nextById.get(prior.id);
    if (!item) throw new Error("Status update is missing ID " + prior.id + ".");
    if (item.kind !== prior.kind || item.legacyLine !== prior.legacyLine || !isDeepStrictEqual(item.transitions.slice(0, prior.transitions.length), prior.transitions)) {
      throw new Error("Status update rewrites history for " + prior.id + ".");
    }
    if (item.reviewAt !== prior.reviewAt && item.transitions.length === prior.transitions.length) {
      throw new Error("Changing reviewAt requires a recorded transition for " + prior.id + ".");
    }
  }
}

function reviewStatus(data, now) {
  const checkedAt = now.toISOString();
  const nowMs = now.getTime();
  if (data.lastCheckedAt && nowMs < Date.parse(data.lastCheckedAt)) {
    throw new Error("Status check time is before the last recorded check for " + data.owner + ".");
  }
  const changes = [];
  const items = data.items.map((item) => {
    if (item.kind !== "claim" || item.status !== "current" || Date.parse(item.reviewAt) > nowMs
      || Date.parse(item.transitions.at(-1).at) >= nowMs) return item;
    const change = {
      from: "current",
      to: "needs review",
      at: checkedAt,
      reason: "Review date reached.",
      evidence: "reviewAt: " + item.reviewAt,
    };
    changes.push({ id: item.id, ...change });
    return { ...item, status: change.to, transitions: [...item.transitions, change] };
  });
  return { data: { ...data, lastCheckedAt: checkedAt, items }, changes };
}

function renderStatus(data) {
  const lines = ["Last checked: " + (data.lastCheckedAt ?? "never")];
  for (const item of data.items) {
    if (["open", "blocked", "needs review"].includes(item.status)) {
      lines.push("- [" + item.status + "] " + item.id + " — " + item.title);
    }
  }
  for (const item of data.unclassified) {
    lines.push("- [unclassified] " + item.source + " — " + item.reason);
  }
  return lines.join("\n");
}

module.exports = { STATUS_FILE, isStatusDocument, parseStatus, formatStatus, validateStatusUpdate, reviewStatus, renderStatus, canTransition };
