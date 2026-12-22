var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// packages/host/rules-entry.js
var rules_entry_exports = {};
__export(rules_entry_exports, {
  AGENDA_SCOPES: () => AGENDA_SCOPES,
  ALLOWED_EXTERNAL_SCHEMES: () => ALLOWED_EXTERNAL_SCHEMES,
  BOARD_ORDER: () => BOARD_ORDER,
  CADENCES: () => CADENCES,
  CHILD_TYPES: () => CHILD_TYPES,
  DONE_STATUSES: () => DONE_STATUSES,
  EXECUTABLE_EXTENSIONS: () => EXECUTABLE_EXTENSIONS,
  FRONTMATTER_ORDER: () => FRONTMATTER_ORDER,
  ITEM_KEY_RE: () => ITEM_KEY_RE,
  ITEM_TYPES: () => ITEM_TYPES,
  LINK_TYPES: () => LINK_TYPES,
  PRIORITIES: () => PRIORITIES,
  PROJECT_FRONTMATTER_ORDER: () => PROJECT_FRONTMATTER_ORDER,
  PROJECT_KEY_RE: () => PROJECT_KEY_RE,
  SCRATCH_DIR: () => SCRATCH_DIR,
  SCRATCH_FRONTMATTER_ORDER: () => SCRATCH_FRONTMATTER_ORDER,
  SCRATCH_ID_RE: () => SCRATCH_ID_RE,
  STATUSES: () => STATUSES,
  STICKY_FIELDS: () => STICKY_FIELDS,
  SYNC_STATES: () => SYNC_STATES,
  TRANSITIONS: () => TRANSITIONS,
  UMBRELLA_LABEL: () => UMBRELLA_LABEL,
  backlogOrder: () => backlogOrder,
  boardColumns: () => boardColumns,
  boardLanes: () => boardLanes,
  canCreate: () => canCreate,
  classifyOpen: () => classifyOpen,
  compareByManualRank: () => compareByManualRank,
  groupIntoBands: () => groupIntoBands,
  initialValues: () => initialValues,
  isClosed: () => isClosed,
  isHandoff: () => isHandoff,
  labelChanged: () => labelChanged,
  legalParents: () => legalParents,
  relabelLinkArgs: () => relabelLinkArgs,
  removeLinkArgs: () => removeLinkArgs,
  reseed: () => reseed,
  toInput: () => toInput,
  validParent: () => validParent,
  visibleBoardStatuses: () => visibleBoardStatuses
});
module.exports = __toCommonJS(rules_entry_exports);

// packages/core/dist/constants.js
var ITEM_TYPES = ["epic", "story", "task", "bug", "subtask"];
var STATUSES = [
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "disregard"
];
var PRIORITIES = ["highest", "high", "medium", "low", "lowest"];
var CADENCES = ["daily", "weekly", "monthly", "quarterly", "none"];
var LINK_TYPES = ["url", "file", "folder", "item", "outlook", "note"];
var SYNC_STATES = ["never", "pending", "pushed", "drifted"];
var AGENDA_SCOPES = [
  "today",
  "week",
  "nextWeek",
  "twoWeeks",
  "month",
  "next30Days"
];
var DONE_STATUSES = ["done", "disregard"];
function isClosed(status) {
  return DONE_STATUSES.includes(status);
}
var UMBRELLA_LABEL = "umbrella";
var TRANSITIONS = {
  todo: ["in_progress", "blocked", "done", "disregard"],
  in_progress: ["in_review", "blocked", "done", "todo", "disregard"],
  in_review: ["in_progress", "done", "blocked", "disregard"],
  blocked: ["todo", "in_progress", "disregard"],
  done: ["todo", "in_progress", "disregard"],
  disregard: ["todo", "in_progress", "done"]
};
var PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
var ITEM_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
var FRONTMATTER_ORDER = [
  "id",
  "key",
  "project",
  "type",
  "summary",
  "status",
  "priority",
  "parent",
  "category",
  "labels",
  "components",
  "assignee",
  "reporter",
  "startDate",
  "dueDate",
  "estimate",
  "cadence",
  "completions",
  "rank",
  "dependsOn",
  "links",
  "attachments",
  "comments",
  "sync",
  "created",
  "updated"
];
var SCRATCH_DIR = "scratch";
var SCRATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var SCRATCH_FRONTMATTER_ORDER = ["id", "created"];
var PROJECT_FRONTMATTER_ORDER = [
  "key",
  "name",
  "category",
  "lead",
  "status",
  "rank",
  "startDate",
  "dueDate",
  "jiraProjectKey",
  "created",
  "updated"
];

// packages/core/dist/ordering.js
var BOARD_ORDER = [
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "disregard"
];
function backlogOrder(items, collapsed = /* @__PURE__ */ new Set()) {
  const present = new Set(items.map((i) => i.key));
  const roots = items.filter((i) => !i.parent || !present.has(i.parent));
  const childrenOf = /* @__PURE__ */ new Map();
  for (const item of items) {
    if (item.parent && present.has(item.parent)) {
      const list = childrenOf.get(item.parent) ?? [];
      list.push(item);
      childrenOf.set(item.parent, list);
    }
  }
  const ordered = [];
  const walk = (item, depth) => {
    const children = childrenOf.get(item.key) ?? [];
    ordered.push({ item, depth, hasChildren: children.length > 0 });
    if (collapsed.has(item.key))
      return;
    for (const child of children)
      walk(child, depth + 1);
  };
  for (const root of roots)
    walk(root, 0);
  return ordered;
}
function visibleBoardStatuses(openOnly, status) {
  return BOARD_ORDER.filter((s) => {
    if (status !== "all" && s !== status)
      return false;
    if (openOnly && isClosed(s))
      return false;
    return true;
  });
}
function boardLanes(items, projectOrder, grouped, statuses = BOARD_ORDER) {
  if (!grouped)
    return [{ project: null, columns: boardColumns(items, projectOrder, statuses) }];
  const byProject = /* @__PURE__ */ new Map();
  for (const item of items) {
    const list = byProject.get(item.project);
    if (list)
      list.push(item);
    else
      byProject.set(item.project, [item]);
  }
  const known = projectOrder.filter((key) => byProject.has(key));
  const knownSet = new Set(known);
  const rest = [...byProject.keys()].filter((key) => !knownSet.has(key)).sort((a, b) => a.localeCompare(b, void 0, { numeric: true }));
  return [...known, ...rest].map((project) => ({
    project,
    columns: boardColumns(byProject.get(project) ?? [], projectOrder, statuses)
  }));
}
function boardColumns(items, projectOrder, statuses = BOARD_ORDER) {
  const projectRank = new Map(projectOrder.map((key, index) => [key, index]));
  return statuses.map((status) => ({
    status,
    items: items.filter((i) => i.status === status).sort((a, b) => {
      const byProject = (projectRank.get(a.project) ?? Number.MAX_SAFE_INTEGER) - (projectRank.get(b.project) ?? Number.MAX_SAFE_INTEGER);
      if (byProject !== 0)
        return byProject;
      return compareByManualRank(a, b);
    })
  }));
}
function compareByManualRank(a, b) {
  if (a.rank !== void 0 && b.rank !== void 0 && a.rank !== b.rank) {
    return a.rank - b.rank;
  }
  if (a.rank !== void 0 && b.rank === void 0)
    return -1;
  if (a.rank === void 0 && b.rank !== void 0)
    return 1;
  return a.key.localeCompare(b.key, void 0, { numeric: true });
}
function groupIntoBands(section, byKey) {
  if (!section.bands?.length)
    return [{ label: null, keys: section.keys }];
  const groups = section.bands.map((band) => ({ ...band, keys: [] }));
  for (const key of section.keys) {
    const due = byKey.get(key)?.dueDate ?? "";
    const index = groups.findIndex((g) => g.from && g.to && due >= g.from && due <= g.to);
    groups[index < 0 ? groups.length - 1 : index].keys.push(key);
  }
  return groups.filter((group) => group.keys.length > 0);
}

// packages/core/dist/item-form.js
function legalParents(items, project, type) {
  if (type === "epic")
    return [];
  return items.filter((candidate) => {
    if (candidate.project !== project)
      return false;
    return type === "subtask" ? ["story", "task", "bug"].includes(candidate.type) : candidate.type === "epic";
  });
}
var CHILD_TYPES = {
  epic: ["story", "task", "bug"],
  story: ["subtask"],
  task: ["subtask"],
  bug: ["subtask"],
  subtask: []
};
var STICKY_FIELDS = ["project", "parent", "category"];
function initialValues(projects, seed = {}) {
  return {
    project: seed.project ?? projects[0]?.key ?? "",
    type: seed.type ?? "task",
    summary: seed.summary ?? "",
    description: seed.description ?? "",
    priority: "medium",
    parent: seed.parent ?? "",
    dueDate: "",
    category: seed.category ?? "",
    labels: "",
    cadence: "none",
    reporter: ""
  };
}
function validParent(items, project, type, parent) {
  if (!parent)
    return "";
  return legalParents(items, project, type).some((c) => c.key === parent) ? parent : "";
}
function reseed(current, next, projects, items) {
  const fresh = initialValues(projects, next);
  const kept = Object.fromEntries(STICKY_FIELDS.map((field) => [field, current[field]]));
  const merged = { ...fresh, ...kept };
  if (!projects.some((p) => p.key === merged.project))
    merged.project = fresh.project;
  merged.parent = validParent(items, merged.project, merged.type, merged.parent);
  return merged;
}
function toInput(values) {
  const summary = values.summary.trim();
  if (!summary || !values.project)
    return null;
  return {
    project: values.project,
    type: values.type,
    summary,
    description: values.description.trim(),
    priority: values.priority,
    parent: values.parent || void 0,
    dueDate: values.dueDate || void 0,
    category: values.category.trim() || void 0,
    // Comma-separated in, array out — same shape as EditableList uses in the
    // detail panel, so the two ways of setting labels agree.
    labels: values.labels.split(",").map((s) => s.trim()).filter(Boolean),
    cadence: values.cadence,
    reporter: values.reporter.trim() || void 0
  };
}
function canCreate(values, saving) {
  return !saving && values.summary.trim() !== "" && !(values.type === "subtask" && !values.parent);
}

// packages/core/dist/link-rows.js
function removeLinkArgs(row) {
  return [row.target, row.type, row.label ?? ""];
}
function relabelLinkArgs(row, newLabel) {
  return { type: row.type, target: row.target, label: row.label ?? "", newLabel: newLabel.trim() };
}
function labelChanged(row, newLabel) {
  return newLabel.trim() !== (row.label ?? "");
}

// packages/core/dist/open-target.js
var ALLOWED_EXTERNAL_SCHEMES = /* @__PURE__ */ new Set(["http:", "https:", "mailto:"]);
var EXECUTABLE_EXTENSIONS = /* @__PURE__ */ new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".com",
  ".scr",
  ".msi",
  ".ps1",
  ".vbs",
  ".js",
  ".jar",
  ".lnk",
  ".url",
  ".reg"
]);
function classifyOpen(target) {
  if (target.kind === "external") {
    let scheme;
    try {
      scheme = new URL(target.value).protocol;
    } catch {
      return { allowed: false, reason: `${target.value} is not a valid URL` };
    }
    if (!ALLOWED_EXTERNAL_SCHEMES.has(scheme)) {
      return { allowed: false, reason: `Refusing to open a ${scheme} link` };
    }
    return { allowed: true };
  }
  const windowsName = withoutStream(windowsBaseName(target.value));
  const windowsExt = extensionOf(windowsName.replace(/[. ]+$/, ""));
  if (EXECUTABLE_EXTENSIONS.has(windowsExt))
    return refuseExecutable(windowsName, windowsExt);
  const posixName = baseName([], target.value, POSIX_SEPARATOR);
  const posixExt = extensionOf(posixName);
  if (EXECUTABLE_EXTENSIONS.has(posixExt))
    return refuseExecutable(posixName, posixExt);
  return { allowed: true };
}
var WINDOWS_SEPARATORS = /[\\/]/;
var POSIX_SEPARATOR = "/";
function refuseExecutable(name, ext) {
  return {
    allowed: false,
    reason: `Refusing to open ${name} \u2014 a ${ext} file would run rather than open`
  };
}
var UNC_ROOT = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/;
function windowsBaseName(value) {
  const unc = UNC_ROOT.exec(value);
  if (unc !== null && unc[1] !== "." && unc[1] !== "?") {
    return baseName([unc[1], unc[2]], value.slice(unc[0].length), WINDOWS_SEPARATORS);
  }
  return baseName([], value, WINDOWS_SEPARATORS);
}
function baseName(root, value, separator) {
  const segments = [...root];
  for (const segment of value.split(separator)) {
    if (segment === "" || segment === ".")
      continue;
    if (segment === "..") {
      if (segments.length > root.length)
        segments.pop();
    } else
      segments.push(segment);
  }
  return segments[segments.length - 1] ?? "";
}
function withoutStream(name) {
  const file = name.replace(/^[A-Za-z]:/, "");
  const colon = file.indexOf(":");
  return colon === -1 ? file : file.slice(0, colon);
}
function extensionOf(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

// packages/core/dist/handoff.js
function isHandoff(comment) {
  const firstLine = comment.body.trim().split(/\r?\n/, 1)[0];
  return firstLine.trim() === "HANDOFF";
}
