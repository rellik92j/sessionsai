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
  blocksFromDoc: () => blocksFromDoc,
  boardColumns: () => boardColumns,
  boardLanes: () => boardLanes,
  canCreate: () => canCreate,
  classifyOpen: () => classifyOpen,
  compareByManualRank: () => compareByManualRank,
  docFromBlocks: () => docFromBlocks,
  groupIntoBands: () => groupIntoBands,
  initialValues: () => initialValues,
  isClosed: () => isClosed,
  isHandoff: () => isHandoff,
  isLosslessDescription: () => isLosslessDescription,
  labelChanged: () => labelChanged,
  legalParents: () => legalParents,
  parseDescription: () => parseDescription,
  relabelLinkArgs: () => relabelLinkArgs,
  removeLinkArgs: () => removeLinkArgs,
  reseed: () => reseed,
  serializeDescription: () => serializeDescription,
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

// packages/core/dist/description.js
var INLINE_RE = /(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_)/g;
function inlineNodes(text) {
  if (!text)
    return [];
  const nodes = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > lastIndex) {
      nodes.push({ kind: "text", text: text.slice(lastIndex, index) });
    }
    if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push({ kind: "link", text: linkMatch[1], href: linkMatch[2] });
      }
    } else if (token.startsWith("`")) {
      nodes.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**")) {
      nodes.push({ kind: "strong", text: token.slice(2, -2) });
    } else {
      nodes.push({ kind: "em", text: token.slice(1, -1) });
    }
    lastIndex = index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return nodes.length ? nodes : [{ kind: "text", text }];
}
var BULLET_ITEM_RE = /^\s*[-*+][^\S\r\u2028\u2029]+(.*)$/s;
var ORDERED_ITEM_RE = /^\s*\d+[.)][^\S\r\u2028\u2029]+(.*)$/s;
function parseDescription(markdown) {
  const blocks = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const flushList = (ordered) => {
    const items = [];
    const pattern = ordered ? ORDERED_ITEM_RE : BULLET_ITEM_RE;
    while (i < lines.length) {
      const m = pattern.exec(lines[i]);
      if (!m)
        break;
      items.push(inlineNodes(m[1]));
      i += 1;
    }
    return { kind: "list", ordered, items };
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (line.startsWith("```")) {
      const language = line.slice(3).trim() || void 0;
      i += 1;
      const buffer = [];
      while (i < lines.length && !lines[i].startsWith("```")) {
        buffer.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: "code", ...language ? { language } : {}, text: buffer.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length,
        content: inlineNodes(heading[2])
      });
      i += 1;
      continue;
    }
    if (BULLET_ITEM_RE.test(line)) {
      blocks.push(flushList(false));
      continue;
    }
    if (ORDERED_ITEM_RE.test(line)) {
      blocks.push(flushList(true));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      const content2 = inlineNodes(quote[1]);
      i += 1;
      while (i < lines.length) {
        const next = /^>\s?(.*)$/.exec(lines[i]);
        if (!next)
          break;
        content2.push({ kind: "break" }, ...inlineNodes(next[1]));
        i += 1;
      }
      blocks.push({ kind: "quote", content: content2 });
      continue;
    }
    const content = inlineNodes(line);
    i += 1;
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[i])) {
      content.push({ kind: "break" }, ...inlineNodes(lines[i]));
      i += 1;
    }
    blocks.push({ kind: "paragraph", content });
  }
  return blocks;
}
function serializeInline(nodes) {
  return nodes.map((node) => {
    switch (node.kind) {
      case "strong":
        return `**${node.text}**`;
      case "em":
        return `*${node.text}*`;
      case "code":
        return `\`${node.text}\``;
      case "link":
        return `[${node.text}](${node.href})`;
      case "break":
        return "\n";
      default:
        return node.text;
    }
  }).join("");
}
function serializeDescription(blocks) {
  return blocks.map((block) => {
    switch (block.kind) {
      case "heading":
        return `${"#".repeat(block.level)} ${serializeInline(block.content)}`;
      case "list":
        return block.items.map((item, index) => block.ordered ? `${index + 1}. ${serializeInline(item)}` : `- ${serializeInline(item)}`).join("\n");
      case "quote":
        return serializeInline(block.content).split("\n").map((line) => `> ${line}`).join("\n");
      case "code":
        return `\`\`\`${block.language ?? ""}
${block.text}
\`\`\``;
      default:
        return serializeInline(block.content);
    }
  }).join("\n\n");
}
function isLosslessDescription(source) {
  return serializeDescription(parseDescription(source)) === source;
}

// packages/core/dist/description-editor.js
function inlineToNodes(nodes) {
  return nodes.flatMap((node) => {
    if (node.kind === "break")
      return [{ type: "hardBreak" }];
    if (!node.text)
      return [];
    switch (node.kind) {
      case "strong":
        return [{ type: "text", text: node.text, marks: [{ type: "bold" }] }];
      case "em":
        return [{ type: "text", text: node.text, marks: [{ type: "italic" }] }];
      case "code":
        return [{ type: "text", text: node.text, marks: [{ type: "code" }] }];
      case "link":
        return [
          { type: "text", text: node.text, marks: [{ type: "link", attrs: { href: node.href } }] }
        ];
      default:
        return [{ type: "text", text: node.text }];
    }
  });
}
function docFromBlocks(blocks) {
  const content = blocks.map((block) => {
    switch (block.kind) {
      case "heading":
        return {
          type: "heading",
          attrs: { level: block.level },
          content: inlineToNodes(block.content)
        };
      case "list":
        return {
          type: block.ordered ? "orderedList" : "bulletList",
          content: block.items.map((item) => ({
            type: "listItem",
            content: [{ type: "paragraph", content: inlineToNodes(item) }]
          }))
        };
      case "quote":
        return {
          type: "blockquote",
          content: [{ type: "paragraph", content: inlineToNodes(block.content) }]
        };
      case "code":
        return {
          type: "codeBlock",
          attrs: { language: block.language ?? null },
          content: block.text ? [{ type: "text", text: block.text }] : []
        };
      default:
        return { type: "paragraph", content: inlineToNodes(block.content) };
    }
  });
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}
var TEXTBLOCKS = /* @__PURE__ */ new Set(["paragraph", "heading", "codeBlock"]);
var LISTS = /* @__PURE__ */ new Set(["bulletList", "orderedList"]);
function isInline(node) {
  return node.type === "hardBreak" || !!node.text;
}
function isBlock(node) {
  return TEXTBLOCKS.has(node.type) || LISTS.has(node.type) || node.type === "listItem" || node.type === "blockquote";
}
function holdsText(node) {
  return TEXTBLOCKS.has(node.type) || (node.content ?? []).some(isInline);
}
var ANY_LINE_END = /\r\n?|\n/;
var PARAGRAPH_LINE_END = /\r?\n/;
function textToInline(node, text, lineEnd) {
  const lines = text.split(lineEnd);
  if (lines.length > 1) {
    return lines.flatMap((line, index) => [
      ...index > 0 ? [{ kind: "break" }] : [],
      ...textToInline(node, line, lineEnd)
    ]);
  }
  if (!text)
    return [];
  const spaced = (make) => {
    const core = text.trim();
    if (!core)
      return [{ kind: "text", text }];
    const start = text.indexOf(core);
    const lead = text.slice(0, start);
    const trail = text.slice(start + core.length);
    return [
      ...lead ? [{ kind: "text", text: lead }] : [],
      make(core),
      ...trail ? [{ kind: "text", text: trail }] : []
    ];
  };
  const marks = (node.marks ?? []).map((m) => m.type);
  const href = node.marks?.find((m) => m.type === "link")?.attrs?.href;
  if (href)
    return spaced((core) => ({ kind: "link", text: core, href }));
  if (marks.includes("code"))
    return [{ kind: "code", text }];
  if (marks.includes("bold"))
    return spaced((core) => ({ kind: "strong", text: core }));
  if (marks.includes("italic"))
    return spaced((core) => ({ kind: "em", text: core }));
  return [{ kind: "text", text }];
}
function inlineUnder(node, lineEnd = ANY_LINE_END) {
  const flowing = holdsText(node);
  const out = [];
  let previous;
  for (const child of node.content ?? []) {
    const apart = previous && (!flowing || isBlock(previous) || isBlock(child));
    if (apart && out.length)
      out.push({ kind: "break" });
    if (child.type === "hardBreak")
      out.push({ kind: "break" });
    else if (child.text)
      out.push(...textToInline(child, child.text, lineEnd));
    else
      out.push(...inlineUnder(child, lineEnd));
    previous = child;
  }
  return out;
}
function plainUnder(node) {
  if (node.type === "hardBreak")
    return "\n";
  return node.text ?? (node.content ?? []).map(plainUnder).join("");
}
function oneLine(nodes) {
  const out = [];
  for (const node of nodes) {
    const run = node.kind === "break" ? { kind: "text", text: " " } : node;
    if (out.length || run.kind !== "text") {
      out.push(run);
      continue;
    }
    const text = run.text.trimStart();
    if (text)
      out.push({ kind: "text", text });
  }
  return out;
}
function itemsUnder(list) {
  return (list.content ?? []).flatMap((item) => {
    const items = [];
    let line = [];
    const endLine = () => {
      if (line.length)
        items.push(oneLine(line));
      line = [];
    };
    const add = (runs) => {
      if (line.length && runs.length)
        line.push({ kind: "break" });
      line.push(...runs);
    };
    const walk = (node) => {
      if (LISTS.has(node.type)) {
        endLine();
        items.push(...itemsUnder(node));
      } else if (isInline(node)) {
        add(inlineUnder({ content: [node] }));
      } else if (holdsText(node)) {
        add(inlineUnder(node));
      } else {
        (node.content ?? []).forEach(walk);
      }
    };
    walk(item);
    endLine();
    return items.length ? items : [[]];
  });
}
function blocksUnder(node) {
  switch (node.type) {
    case "heading":
      return [
        {
          kind: "heading",
          level: node.attrs?.level ?? 1,
          content: oneLine(inlineUnder(node))
        }
      ];
    case "bulletList":
    case "orderedList":
      return [{ kind: "list", ordered: node.type === "orderedList", items: itemsUnder(node) }];
    case "blockquote":
      return [{ kind: "quote", content: inlineUnder(node) }];
    case "codeBlock": {
      const language = node.attrs?.language ?? void 0;
      return [{ kind: "code", ...language ? { language } : {}, text: plainUnder(node) }];
    }
    default: {
      if (!holdsText(node))
        return (node.content ?? []).flatMap(blocksUnder);
      const content = inlineUnder(node, PARAGRAPH_LINE_END);
      return content.length ? [{ kind: "paragraph", content }] : [];
    }
  }
}
function blocksFromDoc(doc) {
  return blocksUnder(doc);
}
