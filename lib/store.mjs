import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const id = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

export function cleanLine(text, max = 56) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export function fallbackSummary(question, exact) {
  const q = cleanLine(question, 52);
  const ex = cleanLine(exact, 28);
  if (!q && ex) return ex;
  if (ex && q.length < 22 && !q.toLowerCase().includes(ex.toLowerCase())) {
    return cleanLine(`${ex}: ${q}`, 56);
  }
  return q || 'Untitled';
}

export function getAncestors(tree, nodeId) {
  const chain = [];
  const seen = new Set();
  let cur = tree.nodes[nodeId];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? tree.nodes[cur.parentId] : null;
  }
  return chain.reverse();
}

export function sanitizeAnchor(raw, parentNode) {
  if (!raw || typeof raw !== 'object') return null;
  const exact = String(raw.exact ?? '').trim();
  if (!exact) return null;
  const messageId = String(raw.messageId ?? '');
  if (!parentNode.messages.some((m) => m.id === messageId)) {
    throw new Error('Anchor messageId does not belong to parent node');
  }
  return {
    messageId,
    exact: exact.slice(0, 500),
    prefix: String(raw.prefix ?? '').slice(-48),
    suffix: String(raw.suffix ?? '').slice(0, 48),
    start: Number.isInteger(raw.start) && raw.start >= 0 ? raw.start : 0,
    end: Number.isInteger(raw.end) && raw.end >= 0 ? raw.end : exact.length,
  };
}

export class TreeStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.filePath)) return { trees: {} };
    const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    return parsed && typeof parsed.trees === 'object' ? parsed : { trees: {} };
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  listTrees() {
    return Object.values(this.data.trees)
      .map((t) => ({
        id: t.id,
        title: t.title,
        workspaceDir: t.workspaceDir,
        nodeCount: Object.keys(t.nodes).length,
        updatedAt: t.updatedAt,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getTree(treeId) {
    return this.data.trees[treeId] ?? null;
  }

  createTree({ title, workspaceDir, externalQuote = null }) {
    const ts = now();
    const treeId = id();
    const rootId = id();
    const cleanTitle = cleanLine(title, 64);
    const cleanQuote = externalQuote ? String(externalQuote).trim().slice(0, 2000) || null : null;
    const tree = {
      id: treeId,
      title: cleanTitle || path.basename(workspaceDir) || 'New tree',
      workspaceDir,
      rootId,
      createdAt: ts,
      updatedAt: ts,
      nodes: {
        [rootId]: {
          id: rootId,
          parentId: null,
          childrenIds: [],
          anchor: null,
          externalQuote: cleanQuote,
          summary: cleanTitle || 'New conversation',
          summarySource: cleanTitle ? 'user' : 'default',
          status: 'open',
          agyConversationId: null,
          messages: [],
          createdAt: ts,
          updatedAt: ts,
        },
      },
    };
    this.data.trees[treeId] = tree;
    this.save();
    return tree;
  }

  deleteTree(treeId) {
    const tree = this.data.trees[treeId];
    if (!tree) return null;
    const nodeIds = Object.keys(tree.nodes);
    delete this.data.trees[treeId];
    this.save();
    return nodeIds;
  }

  createBranch(treeId, { parentId, anchor, question, externalQuote = null }) {
    const tree = this.getTree(treeId);
    if (!tree) return null;
    const parent = tree.nodes[parentId];
    if (!parent) throw new Error('Parent node not found');
    const safeAnchor = sanitizeAnchor(anchor, parent);
    const cleanQuote = !safeAnchor && externalQuote ? String(externalQuote).trim().slice(0, 2000) || null : null;
    const ts = now();
    const childId = id();
    const node = {
      id: childId,
      parentId,
      childrenIds: [],
      anchor: safeAnchor,
      externalQuote: cleanQuote,
      summary: fallbackSummary(question, safeAnchor?.exact ?? cleanQuote),
      summarySource: 'fallback',
      status: 'open',
      agyConversationId: null,
      messages: [],
      createdAt: ts,
      updatedAt: ts,
    };
    tree.nodes[childId] = node;
    parent.childrenIds.push(childId);
    tree.updatedAt = ts;
    this.save();
    return node;
  }

  updateNode(treeId, nodeId, patch) {
    const tree = this.getTree(treeId);
    const node = tree?.nodes[nodeId];
    if (!node) return null;
    if (typeof patch.summary === 'string') {
      const next = cleanLine(patch.summary, 80);
      if (next) {
        node.summary = next;
        node.summarySource = patch.summarySource ?? 'user';
        if (nodeId === tree.rootId) tree.title = next;
      }
    }
    if (patch.status === 'open' || patch.status === 'understood') {
      node.status = patch.status;
    }
    if (typeof patch.agyConversationId === 'string' && patch.agyConversationId) {
      node.agyConversationId = patch.agyConversationId;
    }
    node.updatedAt = now();
    tree.updatedAt = node.updatedAt;
    this.save();
    return node;
  }

  appendMessage(treeId, nodeId, { role, content, tools = [], error = false }) {
    const tree = this.getTree(treeId);
    const node = tree?.nodes[nodeId];
    if (!node) return null;
    const ts = now();
    const msg = { id: id(), role, content: String(content), tools, error, createdAt: ts };
    node.messages.push(msg);
    if (role === 'user' && (node.summarySource === 'default' || (node.messages.length === 1 && node.summarySource === 'fallback'))) {
      const next = fallbackSummary(content, node.anchor?.exact ?? node.externalQuote);
      node.summary = next;
      node.summarySource = 'fallback';
      if (nodeId === tree.rootId) tree.title = next;
    }
    node.updatedAt = ts;
    tree.updatedAt = ts;
    this.save();
    return msg;
  }

  deleteSubtree(treeId, nodeId) {
    const tree = this.getTree(treeId);
    const node = tree?.nodes[nodeId];
    if (!node) return null;
    if (nodeId === tree.rootId) throw new Error('Cannot delete root node; delete the tree instead');
    const parent = tree.nodes[node.parentId];
    if (parent) parent.childrenIds = parent.childrenIds.filter((cid) => cid !== nodeId);
    const removed = [];
    const stack = [nodeId];
    while (stack.length) {
      const curId = stack.pop();
      const cur = tree.nodes[curId];
      if (!cur) continue;
      removed.push(curId);
      stack.push(...cur.childrenIds);
      delete tree.nodes[curId];
    }
    tree.updatedAt = now();
    this.save();
    return removed;
  }
}
