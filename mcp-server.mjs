import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { TreeEngine } from './lib/engine.mjs';

const APP_URI = 'ui://treechat/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const APP_ONLY = { ui: { visibility: ['app'] } };

function parseFlag(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : '';
}

const dataFile =
  parseFlag('--data-file=') ||
  process.env.TREECHAT_DATA_FILE ||
  path.join(os.homedir(), '.gemini', 'config', 'treechat-data', 'trees.json');

const htmlFile =
  parseFlag('--html-file=') ||
  process.env.TREECHAT_APP_HTML ||
  path.join(__dirname, 'app.html');

const engine = new TreeEngine({ dataFile, defaultModel: process.env.AGY_MODEL || '' });

const TOOLS = [
  {
    name: 'open_treechat',
    title: 'TreeChat',
    description:
      'Open TreeChat in the side panel. Pass optional quote, question, and workspaceDir to start a new tree (or branch via treeId/parentNodeId) and immediately begin answering it.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string', description: 'Local repo or folder path to inspect. Defaults to the most recent tree workspace if omitted.' },
        quote: { type: 'string', description: 'Highlighted or quoted text from the main conversation.' },
        question: { type: 'string', description: 'Question to ask. If quote is provided without question, explains the quote in context.' },
        title: { type: 'string', description: 'Optional short title for a new tree.' },
        treeId: { type: 'string', description: 'Optional existing tree ID to branch into instead of creating a new tree.' },
        parentNodeId: { type: 'string', description: 'Optional parent node ID within treeId (defaults to the root node).' },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'TreeChat', hideFloatingComposer: true }],
      },
    },
  },
  {
    name: 'treechat_health',
    description: 'Return TreeChat runtime status and paths.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_list_models',
    description: 'List available agy models for the composer selector.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_list_skills',
    description: 'List available global and workspace skills for slash-command autocomplete.',
    inputSchema: { type: 'object', properties: { workspaceDir: { type: 'string' } } },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_list_trees',
    description: 'List saved conversation trees.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_get_tree',
    description: 'Fetch a full conversation tree by ID.',
    inputSchema: { type: 'object', properties: { treeId: { type: 'string' } }, required: ['treeId'] },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_create_tree',
    description: 'Create a new conversation tree bound to a local workspace folder.',
    inputSchema: {
      type: 'object',
      properties: { workspaceDir: { type: 'string' }, title: { type: 'string' } },
      required: ['workspaceDir'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_delete_tree',
    description: 'Delete a conversation tree and all its branches.',
    inputSchema: { type: 'object', properties: { treeId: { type: 'string' } }, required: ['treeId'] },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_create_branch',
    description: 'Create a child side-question branch under a parent node and optionally send the first question.',
    inputSchema: {
      type: 'object',
      properties: {
        treeId: { type: 'string' },
        parentId: { type: 'string' },
        anchor: { type: ['object', 'null'] },
        question: { type: 'string' },
        model: { type: 'string' },
        send: { type: 'boolean' },
      },
      required: ['treeId', 'parentId'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_update_node',
    description: 'Update a node summary or status (open/understood).',
    inputSchema: {
      type: 'object',
      properties: { treeId: { type: 'string' }, nodeId: { type: 'string' }, summary: { type: 'string' }, status: { type: 'string' } },
      required: ['treeId', 'nodeId'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_delete_node',
    description: 'Delete a non-root node and its descendants.',
    inputSchema: { type: 'object', properties: { treeId: { type: 'string' }, nodeId: { type: 'string' } }, required: ['treeId', 'nodeId'] },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_send_message',
    description: 'Send a user message inside a node and start streaming via agy.',
    inputSchema: {
      type: 'object',
      properties: { treeId: { type: 'string' }, nodeId: { type: 'string' }, content: { type: 'string' }, model: { type: 'string' } },
      required: ['treeId', 'nodeId', 'content'],
    },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_abort',
    description: 'Abort a running agy turn on a node.',
    inputSchema: { type: 'object', properties: { treeId: { type: 'string' }, nodeId: { type: 'string' } }, required: ['treeId', 'nodeId'] },
    _meta: APP_ONLY,
  },
  {
    name: 'treechat_poll',
    description: 'Poll incremental stream events and active run snapshots since a sequence number.',
    inputSchema: { type: 'object', properties: { sinceSeq: { type: 'number' } } },
    _meta: APP_ONLY,
  },
];

function ok(structuredContent, text = 'ok') {
  return { content: [{ type: 'text', text }], structuredContent };
}

async function handleTool(name, args = {}) {
  switch (name) {
    case 'open_treechat': {
      const result = engine.open(args);
      const text = result.started
        ? 'Opened TreeChat in the side panel and started answering your question.'
        : 'Opened TreeChat in the side panel.';
      return ok(result, text);
    }
    case 'treechat_health':
      return ok(engine.health());
    case 'treechat_list_models':
      return ok(await engine.listModels());
    case 'treechat_list_skills':
      return ok(engine.listSkills(args.workspaceDir));
    case 'treechat_list_trees':
      return ok(engine.listTrees());
    case 'treechat_get_tree':
      return ok(engine.getTree(args.treeId));
    case 'treechat_create_tree':
      return ok(engine.createTree({ workspaceDir: args.workspaceDir, title: args.title }));
    case 'treechat_delete_tree':
      return ok(engine.deleteTree(args.treeId));
    case 'treechat_create_branch':
      return ok(engine.createBranch(args.treeId, args));
    case 'treechat_update_node':
      return ok(engine.updateNode(args.treeId, args.nodeId, args));
    case 'treechat_delete_node':
      return ok(engine.deleteNode(args.treeId, args.nodeId));
    case 'treechat_send_message':
      return ok(engine.sendMessage(args.treeId, args.nodeId, args.content, args.model));
    case 'treechat_abort':
      return ok(engine.abort(args.treeId, args.nodeId));
    case 'treechat_poll':
      return ok(engine.poll(Number(args.sinceSeq ?? 0)));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const server = new Server(
  { name: 'treechat', version: '0.1.0' },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'TreeChat',
      description: 'Branching conversation tree UI for exploring code and documentation.',
      mimeType: APP_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) throw new Error(`Unknown resource: ${req.params.uri}`);
  const html = fs.readFileSync(htmlFile, 'utf8');
  return {
    contents: [{ uri: APP_URI, mimeType: APP_MIME, text: html, _meta: { ui: { prefersBorder: false } } }],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    return await handleTool(req.params.name, req.params.arguments ?? {});
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err?.message || String(err) }] };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const shutdown = () => {
  engine.abortAll();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
