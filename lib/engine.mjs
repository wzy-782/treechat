import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPrompt, listAgyModels, listAvailableSkills, resolveAgyBin, runAgyTurn, summarizeNode } from './agy.mjs';
import { TreeStore } from './store.mjs';

const MAX_EVENT_BUFFER = 2000;

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function resolveWorkspaceDir(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw httpError('Workspace folder path is required', 400);
  const expanded = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  const abs = path.resolve(expanded);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw httpError(`Folder does not exist: ${abs}`, 400);
  }
  if (!stat.isDirectory()) throw httpError(`Path is not a directory: ${abs}`, 400);
  return abs;
}

export function runKey(treeId, nodeId) {
  return `${treeId}:${nodeId}`;
}

export class TreeEngine {
  constructor({ dataFile, defaultModel = '' }) {
    this.dataFile = dataFile;
    this.defaultModel = defaultModel;
    this.store = new TreeStore(dataFile);
    this.activeRuns = new Map(); // key -> { treeId, nodeId, text, tools, abort }
    this.pendingSummaries = 0;
    this.seq = 0;
    this.eventLog = []; // { seq, event, data }
    this.listeners = new Set();
  }

  #emit(event, data) {
    const entry = { seq: ++this.seq, event, data };
    this.eventLog.push(entry);
    if (this.eventLog.length > MAX_EVENT_BUFFER) {
      this.eventLog.splice(0, this.eventLog.length - MAX_EVENT_BUFFER);
    }
    for (const fn of this.listeners) fn(entry);
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getActiveRuns() {
    return [...this.activeRuns.values()].map(({ treeId, nodeId, text, tools }) => ({
      treeId,
      nodeId,
      text,
      tools: [...tools],
    }));
  }

  poll(sinceSeq = 0) {
    const oldest = this.eventLog.length ? this.eventLog[0].seq : this.seq + 1;
    const activeRuns = this.getActiveRuns();
    if (!Number.isFinite(sinceSeq) || sinceSeq <= 0 || sinceSeq < oldest - 1) {
      return { seq: this.seq, reset: true, events: [], activeRuns, pendingSummaries: this.pendingSummaries };
    }
    const events = this.eventLog.filter((e) => e.seq > sinceSeq);
    return { seq: this.seq, reset: false, events, activeRuns, pendingSummaries: this.pendingSummaries };
  }

  health() {
    return { ok: true, agyBin: resolveAgyBin(), homeDir: os.homedir(), dataFile: this.dataFile, defaultModel: this.defaultModel };
  }

  async listModels() {
    const models = await listAgyModels(resolveAgyBin());
    return { models, defaultModel: this.defaultModel };
  }

  listSkills(workspaceDir = '') {
    return { skills: listAvailableSkills(String(workspaceDir ?? '').trim()) };
  }

  listTrees() {
    return { trees: this.store.listTrees() };
  }

  getTree(treeId) {
    const tree = this.store.getTree(treeId);
    if (!tree) throw httpError('Tree not found', 404);
    return { tree };
  }

  createTree({ workspaceDir, title }) {
    const abs = resolveWorkspaceDir(workspaceDir);
    return { tree: this.store.createTree({ workspaceDir: abs, title }) };
  }

  deleteTree(treeId) {
    const removed = this.store.deleteTree(treeId);
    if (!removed) throw httpError('Tree not found', 404);
    for (const nid of removed) this.activeRuns.get(runKey(treeId, nid))?.abort?.();
    return { ok: true };
  }

  createBranch(treeId, { parentId, anchor, question, externalQuote = null, model = '', send = true }) {
    const cleanQ = String(question ?? '').trim();
    const node = this.store.createBranch(treeId, { parentId, anchor, question: cleanQ, externalQuote });
    if (!node) throw httpError('Tree not found', 404);
    let userMessage = null;
    if (cleanQ && send !== false) {
      userMessage = this.sendMessage(treeId, node.id, cleanQ, model).userMessage;
    }
    return { node: this.store.getTree(treeId).nodes[node.id], userMessage };
  }

  open({ workspaceDir, title, treeId, parentNodeId, quote, question } = {}) {
    const cleanQuote = String(quote ?? '').trim();
    const cleanQ = String(question ?? '').trim() || (cleanQuote ? 'Explain this clearly in the context of the repository.' : '');
    if (!cleanQuote && !cleanQ && !treeId) return { opened: true };

    if (treeId) {
      const tree = this.store.getTree(treeId);
      if (!tree) throw httpError('Tree not found', 404);
      const targetParent = parentNodeId || tree.rootId;
      if (!tree.nodes[targetParent]) throw httpError('Parent node not found', 404);
      if (!cleanQuote && !cleanQ) return { opened: true, treeId: tree.id, nodeId: targetParent, started: false };
      if (!resolveAgyBin()) throw httpError('agy CLI not found. Set AGY_BIN or install agy.', 500);
      const { node } = this.createBranch(tree.id, { parentId: targetParent, anchor: null, externalQuote: cleanQuote || null, question: cleanQ });
      return { opened: true, treeId: tree.id, nodeId: node.id, started: true };
    }

    if (!resolveAgyBin()) throw httpError('agy CLI not found. Set AGY_BIN or install agy.', 500);
    const dirInput = String(workspaceDir ?? '').trim() || this.store.listTrees()[0]?.workspaceDir;
    if (!dirInput) throw httpError('workspaceDir is required to start the first tree', 400);
    const abs = resolveWorkspaceDir(dirInput);
    const tree = this.store.createTree({ workspaceDir: abs, title, externalQuote: cleanQuote || null });
    this.sendMessage(tree.id, tree.rootId, cleanQ);
    return { opened: true, treeId: tree.id, nodeId: tree.rootId, started: true };
  }

  updateNode(treeId, nodeId, { summary, status }) {
    const node = this.store.updateNode(treeId, nodeId, { summary, status });
    if (!node) throw httpError('Node not found', 404);
    return { node, treeTitle: this.store.getTree(treeId).title };
  }

  deleteNode(treeId, nodeId) {
    const removed = this.store.deleteSubtree(treeId, nodeId);
    if (!removed) throw httpError('Node not found', 404);
    for (const nid of removed) this.activeRuns.get(runKey(treeId, nid))?.abort?.();
    return { removed };
  }

  sendMessage(treeId, nodeId, rawContent, rawModel = '') {
    const tree = this.store.getTree(treeId);
    const node = tree?.nodes[nodeId];
    if (!node) throw httpError('Node not found', 404);
    const question = String(rawContent ?? '').trim();
    if (!question) throw httpError('Message content is required', 400);
    const model = String(rawModel ?? '').trim() || this.defaultModel;
    if (model && !/^[a-z0-9._-]+$/i.test(model)) throw httpError('Invalid model identifier', 400);

    const agyBin = resolveAgyBin();
    if (!agyBin) throw httpError('agy CLI not found. Set AGY_BIN or install agy.', 500);
    const key = runKey(tree.id, node.id);
    if (this.activeRuns.has(key)) throw httpError('This node is already running', 409);

    const prompt = buildPrompt({ tree, node, question });
    const wasFirstTurn = node.messages.length === 0;
    const userMessage = this.store.appendMessage(tree.id, node.id, { role: 'user', content: question });
    const run = { treeId: tree.id, nodeId: node.id, text: '', tools: [], abort: null };
    this.activeRuns.set(key, run);
    this.#emit('node:start', { treeId: tree.id, nodeId: node.id, userMessage, summary: node.summary, treeTitle: tree.title });

    const { promise, abort } = runAgyTurn({
      agyBin,
      cwd: tree.workspaceDir,
      prompt,
      conversationId: node.agyConversationId,
      model,
      onEvent: (evt) => {
        if (evt.type === 'tool') {
          run.tools.push(evt.label);
          this.#emit('node:tool', { treeId: tree.id, nodeId: node.id, label: evt.label });
        } else if (evt.type === 'delta') {
          run.text += evt.delta;
          this.#emit('node:delta', { treeId: tree.id, nodeId: node.id, delta: evt.delta });
        }
      },
    });
    run.abort = abort;

    promise.then((res) => {
      this.activeRuns.delete(key);
      const liveNode = this.store.getTree(tree.id)?.nodes[node.id];
      if (!liveNode) return;
      if (res.conversationId) this.store.updateNode(tree.id, node.id, { agyConversationId: res.conversationId });
      if (res.aborted) {
        const msg = res.text?.trim()
          ? this.store.appendMessage(tree.id, node.id, { role: 'assistant', content: `${res.text.trimEnd()}\n\n*(stopped)*`, tools: res.tools })
          : null;
        this.#emit('node:done', { treeId: tree.id, nodeId: node.id, message: msg, aborted: true });
        return;
      }
      const content = res.error ? `Error: ${res.error}` : res.text;
      const msg = this.store.appendMessage(tree.id, node.id, { role: 'assistant', content, tools: res.tools, error: Boolean(res.error) });
      this.#emit('node:done', { treeId: tree.id, nodeId: node.id, message: msg });

      if (wasFirstTurn && !res.error && liveNode.summarySource !== 'user') {
        this.pendingSummaries++;
        summarizeNode({ agyBin, question, answer: content, quote: liveNode.anchor?.exact ?? liveNode.externalQuote })
          .then((summary) => {
            if (!summary) return;
            const current = this.store.getTree(tree.id)?.nodes[node.id];
            if (!current || current.summarySource === 'user') return;
            const updated = this.store.updateNode(tree.id, node.id, { summary, summarySource: 'ai' });
            this.#emit('node:summary', {
              treeId: tree.id,
              nodeId: node.id,
              summary: updated.summary,
              treeTitle: this.store.getTree(tree.id).title,
            });
          })
          .finally(() => {
            this.pendingSummaries = Math.max(0, this.pendingSummaries - 1);
          });
      }
    });

    return { userMessage };
  }

  abort(treeId, nodeId) {
    const run = this.activeRuns.get(runKey(treeId, nodeId));
    if (run) run.abort?.();
    return { ok: Boolean(run) };
  }

  abortAll() {
    for (const run of this.activeRuns.values()) run.abort?.();
  }
}
