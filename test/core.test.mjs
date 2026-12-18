import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  buildPrompt,
  formatToolLabel,
  listAvailableSkills,
  parseModelsOutput,
  parseSkillFrontmatter,
  parseStreamLine,
} from '../lib/agy.mjs';
import { TreeStore } from '../lib/store.mjs';
import {
  countOpenDescendants,
  exportTreeMarkdown,
  filterTreeNodes,
  getAncestorIds,
  groupModels,
  layoutTree,
  pickDefaultEffort,
  resolveAnchor,
  resolveGroupedModel,
  splitAnchorSegments,
} from '../public/core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'treechat-test-'));
}

test('TreeStore manages nested branches, atomic persistence, and cascade delete', () => {
  const dir = mkTmp();
  const file = path.join(dir, 'trees.json');
  try {
    const store = new TreeStore(file);
    const tree = store.createTree({ workspaceDir: dir, title: '' });
    assert.equal(tree.nodes[tree.rootId].summarySource, 'default');

    const rootUser = store.appendMessage(tree.id, tree.rootId, { role: 'user', content: 'How does RDMA work?' });
    assert.equal(tree.title, 'How does RDMA work?');
    const rootAsst = store.appendMessage(tree.id, tree.rootId, {
      role: 'assistant',
      content: 'RDMA uses a queue pair (QP) and memory region (MR) to bypass the kernel.',
    });

    assert.throws(() => store.createBranch(tree.id, {
      parentId: tree.rootId,
      anchor: { messageId: 'missing', exact: 'QP' },
      question: 'What is QP?',
    }));

    const child = store.createBranch(tree.id, {
      parentId: tree.rootId,
      anchor: { messageId: rootAsst.id, exact: 'queue pair', prefix: 'uses a ', suffix: ' (QP)', start: 12, end: 22 },
      question: 'What is it?',
    });
    assert.match(child.summary, /queue pair/i);
    const childAsst = store.appendMessage(tree.id, child.id, { role: 'assistant', content: 'A QP has a send and receive queue.' });
    const sibling = store.createBranch(tree.id, { parentId: tree.rootId, anchor: null, question: 'Explain MR' });
    const grand = store.createBranch(tree.id, {
      parentId: child.id,
      anchor: { messageId: childAsst.id, exact: 'send and receive queue', start: 11, end: 33 },
      question: 'How deep are they?',
    });

    const prompt = buildPrompt({ tree, node: grand, question: 'How deep are they?' });
    assert.match(prompt, /stay read-only/i);
    assert.match(prompt, /How does RDMA work\? > /);
    assert.match(prompt, /send and receive queue/);

    store.updateNode(tree.id, grand.id, { agyConversationId: 'conv-123' });
    assert.equal(buildPrompt({ tree, node: tree.nodes[grand.id], question: 'Follow-up' }), 'Follow-up');

    store.updateNode(tree.id, tree.rootId, { summary: 'RDMA overview', status: 'understood' });
    const reloaded = new TreeStore(file);
    assert.equal(reloaded.getTree(tree.id).title, 'RDMA overview');
    assert.equal(Object.keys(reloaded.getTree(tree.id).nodes).length, 4);
    assert.deepEqual([...getAncestorIds(reloaded.getTree(tree.id), grand.id)], [grand.id, child.id, tree.rootId]);

    assert.throws(() => reloaded.deleteSubtree(tree.id, tree.rootId));
    const removed = reloaded.deleteSubtree(tree.id, child.id);
    assert.deepEqual(new Set(removed), new Set([child.id, grand.id]));
    assert.deepEqual(reloaded.getTree(tree.id).nodes[tree.rootId].childrenIds, [sibling.id]);
    assert.ok(rootUser.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveAnchor disambiguates repeated text and splitAnchorSegments handles overlaps', () => {
  const text = 'Alpha talks to beta. Later alpha checks beta again.';
  const exact = resolveAnchor(text, { exact: 'beta', start: 15, end: 19, prefix: 'to ', suffix: '. Later' });
  assert.deepEqual(exact, { start: 15, end: 19 });

  const shifted = resolveAnchor(text, { exact: 'beta', start: 0, end: 4, prefix: 'checks ', suffix: ' again' });
  assert.deepEqual(shifted, { start: 40, end: 44 });
  assert.equal(resolveAnchor(text, { exact: 'gamma', start: 0, end: 5 }), null);

  const a = { id: 'a' };
  const b = { id: 'b' };
  const segs = splitAnchorSegments([
    { node: a, start: 0, end: 10 },
    { node: b, start: 4, end: 14 },
  ]);
  assert.deepEqual(segs, [
    { start: 0, end: 4, nodes: [a] },
    { start: 4, end: 10, nodes: [a, b] },
    { start: 10, end: 14, nodes: [b] },
  ]);
});

test('layoutTree places wide and deep nodes without overlap', () => {
  const tree = {
    rootId: 'r',
    nodes: {
      r: { id: 'r', parentId: null, childrenIds: ['c1', 'c2', 'c3'] },
      c1: { id: 'c1', parentId: 'r', childrenIds: ['g1', 'g2'] },
      c2: { id: 'c2', parentId: 'r', childrenIds: [] },
      c3: { id: 'c3', parentId: 'r', childrenIds: ['g3'] },
      g1: { id: 'g1', parentId: 'c1', childrenIds: ['gg1'] },
      g2: { id: 'g2', parentId: 'c1', childrenIds: [] },
      g3: { id: 'g3', parentId: 'c3', childrenIds: [] },
      gg1: { id: 'gg1', parentId: 'g1', childrenIds: [] },
    },
  };
  const { positions, edges } = layoutTree(tree);
  assert.equal(edges.length, 7);
  assert.equal(positions.gg1.depth, 3);
  const boxes = Object.values(positions);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false);
    }
  }
});

test('parseStreamLine, parseModelsOutput, and formatToolLabel handle agy CLI outputs', () => {
  assert.equal(parseStreamLine('warning: something'), null);
  assert.deepEqual(parseStreamLine(' {"event":"init"} '), { event: 'init' });
  assert.equal(formatToolLabel('read_file', { Path: '/a/b/c.cc' }), 'Reading b/c.cc');
  assert.equal(formatToolLabel('grep_search', { Query: 'foo' }), 'Searching "foo"');
  assert.deepEqual(
    parseModelsOutput('\x1b[32mauto\x1b[0m\tGemini Pro Next\ngemini-flash-next\tGemini Flash Next\ninvalid line\n'),
    [
      { id: 'auto', label: 'Gemini Pro Next' },
      { id: 'gemini-flash-next', label: 'Gemini Flash Next' },
    ],
  );
});

test('countOpenDescendants, filterTreeNodes, and exportTreeMarkdown work on nested trees', () => {
  const tree = {
    title: 'Transfer study',
    workspaceDir: '/repo/demo',
    rootId: 'r',
    nodes: {
      r: {
        id: 'r',
        parentId: null,
        childrenIds: ['c1', 'c2'],
        summary: 'Transfer engine',
        status: 'understood',
        messages: [{ role: 'user', content: 'Overview?' }, { role: 'assistant', content: 'Uses RDMA.' }],
      },
      c1: {
        id: 'c1',
        parentId: 'r',
        childrenIds: ['g1'],
        anchor: { exact: 'RDMA' },
        summary: 'RDMA basics',
        status: 'understood',
        messages: [{ role: 'assistant', content: 'Queue pairs.' }],
      },
      c2: {
        id: 'c2',
        parentId: 'r',
        childrenIds: [],
        summary: 'Ring buffer',
        status: 'open',
        messages: [{ role: 'assistant', content: 'Pinned ring buffer.' }],
      },
      g1: {
        id: 'g1',
        parentId: 'c1',
        childrenIds: [],
        summary: 'QP depth',
        status: 'open',
        messages: [{ role: 'user', content: 'How deep?' }],
      },
    },
  };

  assert.deepEqual(countOpenDescendants(tree), { r: 2, c1: 1, c2: 0, g1: 0 });

  const openFilter = filterTreeNodes(tree, { openOnly: true });
  assert.deepEqual([...openFilter.matched].sort(), ['c2', 'g1']);
  assert.deepEqual([...openFilter.visible].sort(), ['c1', 'c2', 'g1', 'r']);

  const searchFilter = filterTreeNodes(tree, { query: 'pinned' });
  assert.deepEqual([...searchFilter.matched], ['c2']);
  assert.deepEqual([...searchFilter.visible].sort(), ['c2', 'r']);

  const md = exportTreeMarkdown(tree);
  assert.match(md, /^# Transfer study/m);
  assert.match(md, /^## \[x\] Transfer engine/m);
  assert.match(md, /^### \[x\] RDMA basics/m);
  assert.match(md, /> Highlighted from parent: RDMA/);
  assert.match(md, /^#### \[ \] QP depth/m);
});

test('groupModels pairs base models with sorted thinking efforts and resolves exact IDs', () => {
  const groups = groupModels([
    { id: 'auto', label: 'Gemini Pro Next' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'fable-5.2-max', label: 'Claude Fable 5.2 (Max)' },
    { id: 'fable-5.2-medium', label: 'Claude Fable 5.2 (Medium)' },
  ]);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups[0], { base: 'Gemini Pro Next', id: 'auto', efforts: [] });
  assert.deepEqual(groups[1].efforts.map((e) => e.effort), ['Low', 'High', 'XHigh']);
  assert.equal(pickDefaultEffort(groups[1].efforts, 'XHigh'), 'XHigh');
  assert.equal(pickDefaultEffort(groups[2].efforts, 'XHigh'), 'Medium');
  assert.equal(resolveGroupedModel(groups, 'Gemini 4 Neon', 'High'), 'gemini-4-neon-high');
  assert.equal(resolveGroupedModel(groups, 'Gemini Pro Next', 'High'), 'auto');
  assert.equal(resolveGroupedModel(groups, '', 'High'), '');
});

test('listAvailableSkills discovers workspace and global skills and buildPrompt preserves leading slash commands', () => {
  const dir = mkTmp();
  const home = path.join(dir, 'home');
  const ws = path.join(dir, 'ws');
  try {
    fs.mkdirSync(path.join(ws, '.agents', 'skills', 'repo-guide'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.agents', 'skills', 'repo-guide', 'SKILL.md'), '---\nname: repo-guide\ndescription: >-\n  Workspace\n  guide\n---\nBody');
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'skills', 'hidden'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\ndisable-slash-command: true\ndescription: Hidden\n---\n');
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'demo', 'skills', 'explain'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'plugins', 'demo', 'plugin.json'), '{"name":"demo"}');
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'plugins', 'demo', 'skills', 'explain', 'SKILL.md'), '---\nname: explain\ndescription: Explain code\n---\n');
    fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'off', 'skills', 'nope'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'plugins', 'off', 'plugin.json'), '{"name":"off","disabled":true}');
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'plugins', 'off', 'skills', 'nope', 'SKILL.md'), '---\nname: nope\ndescription: Disabled\n---\n');

    assert.equal(parseSkillFrontmatter('---\nname: a\ndescription: "hi"\n---').description, 'hi');
    const skills = listAvailableSkills(ws, home);
    assert.deepEqual(skills, [
      { name: 'explain', description: 'Explain code' },
      { name: 'repo-guide', description: 'Workspace guide' },
    ]);

    const slashPrompt = buildPrompt({
      tree: { nodes: { r: { id: 'r', parentId: null, summary: 'Root', messages: [] } } },
      node: { id: 'c', parentId: 'r', anchor: null, externalQuote: 'RDMA', agyConversationId: null },
      question: '/explain how it works',
    });
    assert.ok(slashPrompt.startsWith('/explain how it works\n\n---\nContext:'));
    assert.match(slashPrompt, /> RDMA/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP server validates Origin, streams mock agy turn, and persists result', async () => {
  const dir = mkTmp();
  const fakeAgy = path.join(dir, 'fake-agy');
  fs.writeFileSync(fakeAgy, [
    '#!/usr/bin/env bash',
    'if [[ "$*" == *"--output-format json"* ]]; then',
    '  echo \'{"response":"Short mock title"}\'',
    '  exit 0',
    'fi',
    'echo \'{"event":"init","conversation_id":"mock-conv-1"}\'',
    'echo \'{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"parameters":{"Path":"src/main.rs"}}}}\'',
    'echo \'{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hello "}}\'',
    'echo \'{"event":"result","result":{"conversation_id":"mock-conv-1","status":"SUCCESS","response":"Hello **world**"}}\'',
  ].join('\n'), { mode: 0o755 });

  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    env: { ...process.env, PORT: '0', TREECHAT_DATA_FILE: path.join(dir, 'trees.json'), AGY_BIN: fakeAgy },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (m) resolve(m[0]);
      });
      child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
    });

    const badOrigin = await fetch(`${baseUrl}/api/trees`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceDir: dir }),
    });
    assert.equal(badOrigin.status, 403);

    const badDir = await fetch(`${baseUrl}/api/trees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceDir: path.join(dir, 'nope') }),
    });
    assert.equal(badDir.status, 400);

    const created = await fetch(`${baseUrl}/api/trees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceDir: dir }),
    }).then((r) => r.json());
    const treeId = created.tree.id;
    const rootId = created.tree.rootId;

    const sendRes = await fetch(`${baseUrl}/api/trees/${treeId}/nodes/${rootId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Explain main.rs' }),
    });
    assert.equal(sendRes.status, 202);

    // Wait briefly for mock agy + async summary to finish.
    let finalTree;
    for (let i = 0; i < 40; i++) {
      finalTree = (await fetch(`${baseUrl}/api/trees/${treeId}`).then((r) => r.json())).tree;
      if (finalTree.nodes[rootId].messages.length === 2 && finalTree.nodes[rootId].summary === 'Short mock title') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(finalTree.nodes[rootId].agyConversationId, 'mock-conv-1');
    assert.equal(finalTree.nodes[rootId].messages[1].content, 'Hello **world**');
    assert.deepEqual(finalTree.nodes[rootId].messages[1].tools, ['Reading src/main.rs']);
    assert.equal(finalTree.nodes[rootId].summary, 'Short mock title');
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled MCP App stdio server exposes aux_pane tool, app.html, and polling round-trip', async () => {
  const dir = mkTmp();
  const fakeAgy = path.join(dir, 'fake-agy');
  fs.writeFileSync(fakeAgy, [
    '#!/usr/bin/env bash',
    'if [[ "$1" == "models" ]]; then',
    '  printf "auto\\tDefault Model\\nfast-1\\tFast Model\\n"',
    '  exit 0',
    'fi',
    'echo \'{"event":"init","conversation_id":"mcp-conv-1"}\'',
    'echo \'{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hi from MCP"}}\'',
    'echo \'{"event":"result","result":{"conversation_id":"mcp-conv-1","status":"SUCCESS","response":"Hi from MCP"}}\'',
  ].join('\n'), { mode: 0o755 });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'dist', 'mcp-server.cjs'), `--data-file=${path.join(dir, 'trees.json')}`],
    env: { ...process.env, AGY_BIN: fakeAgy, TREECHAT_SUMMARY_MODEL: 'off' },
  });
  const client = new Client({ name: 'test-host', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const open = tools.find((t) => t.name === 'open_treechat');
    assert.ok(open);
    assert.equal(open._meta?.ui?.resourceUri, 'ui://treechat/app.html');
    assert.equal(open._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.type, 'aux_pane');
    assert.equal(open._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.hideFloatingComposer, true);
    const internal = tools.filter((t) => t.name !== 'open_treechat');
    assert.ok(internal.every((t) => JSON.stringify(t._meta?.ui?.visibility) === '["app"]'));

    const res = await client.readResource({ uri: 'ui://treechat/app.html' });
    assert.equal(res.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(res.contents[0].text.includes('<style>') && res.contents[0].text.includes('<script>'));
    assert.ok(!res.contents[0].text.includes('href="/style.css"'));

    const created = await client.callTool({ name: 'treechat_create_tree', arguments: { workspaceDir: dir, title: 'Demo' } });
    const tree = created.structuredContent.tree;
    assert.equal(tree.title, 'Demo');

    const listedModels = (await client.callTool({ name: 'treechat_list_models', arguments: {} })).structuredContent;
    assert.deepEqual(listedModels.models, [
      { id: 'auto', label: 'Default Model' },
      { id: 'fast-1', label: 'Fast Model' },
    ]);

    const listedSkills = (await client.callTool({ name: 'treechat_list_skills', arguments: { workspaceDir: dir } })).structuredContent;
    assert.ok(Array.isArray(listedSkills.skills));

    const sent = await client.callTool({
      name: 'treechat_send_message',
      arguments: { treeId: tree.id, nodeId: tree.rootId, content: 'Hello', model: 'fast-1' },
    });
    assert.equal(sent.structuredContent.userMessage.content, 'Hello');

    let seq = 0;
    let done = false;
    for (let i = 0; i < 40; i++) {
      const polled = (await client.callTool({ name: 'treechat_poll', arguments: { sinceSeq: seq } })).structuredContent;
      seq = polled.seq;
      if (polled.events.some((e) => e.event === 'node:done')) { done = true; break; }
      const fetched = (await client.callTool({ name: 'treechat_get_tree', arguments: { treeId: tree.id } })).structuredContent.tree;
      if (fetched.nodes[tree.rootId].messages.length === 2) { done = true; break; }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(done, true);
    const fetched = (await client.callTool({ name: 'treechat_get_tree', arguments: { treeId: tree.id } })).structuredContent.tree;
    assert.equal(fetched.nodes[tree.rootId].messages[1].content, 'Hi from MCP');

    // Empty open_treechat({}) opens without creating a tree.
    const emptyOpen = (await client.callTool({ name: 'open_treechat', arguments: {} })).structuredContent;
    assert.deepEqual(emptyOpen, { opened: true });
    assert.equal((await client.callTool({ name: 'treechat_list_trees', arguments: {} })).structuredContent.trees.length, 1);

    // open_treechat with quote (no question) creates a new tree and defaults the question.
    const quotedOpen = (await client.callTool({
      name: 'open_treechat',
      arguments: { workspaceDir: dir, quote: 'queue pair (QP)' },
    })).structuredContent;
    assert.equal(quotedOpen.opened, true);
    assert.equal(quotedOpen.started, true);
    assert.ok(quotedOpen.treeId && quotedOpen.nodeId);
    const qTree = (await client.callTool({ name: 'treechat_get_tree', arguments: { treeId: quotedOpen.treeId } })).structuredContent.tree;
    assert.equal(qTree.nodes[qTree.rootId].externalQuote, 'queue pair (QP)');
    assert.match(qTree.nodes[qTree.rootId].messages[0].content, /explain/i);

    // open_treechat with treeId attaches a child branch under the specified parentNodeId.
    const branchOpen = (await client.callTool({
      name: 'open_treechat',
      arguments: { treeId: tree.id, parentNodeId: tree.rootId, quote: 'MR', question: 'What is MR?' },
    })).structuredContent;
    assert.equal(branchOpen.treeId, tree.id);
    assert.notEqual(branchOpen.nodeId, tree.rootId);
    const updatedTree = (await client.callTool({ name: 'treechat_get_tree', arguments: { treeId: tree.id } })).structuredContent.tree;
    assert.equal(updatedTree.nodes[branchOpen.nodeId].externalQuote, 'MR');
    assert.equal(updatedTree.nodes[branchOpen.nodeId].parentId, tree.rootId);
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
