import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { cleanLine, getAncestors } from './store.mjs';

const READ_ONLY_NOTE =
  'You are helping the user understand code and documentation in the current workspace. ' +
  'Stay read-only (do not create, edit, or delete files, and avoid mutating commands) ' +
  'unless the user explicitly asks you to modify something.';

function isExecutable(p) {
  try {
    fs.accessSync(p, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBin() {
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  const dirs = [
    path.join(os.homedir(), '.gemini', 'bin'),
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
  ];
  const candidates = [
    process.env.AGY_BIN,
    ...dirs.flatMap((d) => names.map((n) => path.join(d, n))),
  ].filter(Boolean);
  return candidates.find(isExecutable) ?? null;
}

export function parseModelsOutput(raw) {
  const models = [];
  const seen = new Set();
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const clean = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
    if (!clean) continue;
    const parts = clean.includes('\t') ? clean.split('\t') : clean.split(/\s{2,}/);
    const id = parts[0]?.trim();
    const label = parts.slice(1).join(' ').trim();
    if (!id || !label || !/^[a-z0-9._-]+$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

let cachedModels = null;
export async function listAgyModels(agyBin) {
  if (cachedModels) return cachedModels;
  if (!agyBin) return [];
  const list = await new Promise((resolve) => {
    const child = spawn(agyBin, ['models'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); resolve([]); }, 8000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? parseModelsOutput(out) : []);
    });
  });
  if (list.length) cachedModels = list;
  return list;
}

export function parseSkillFrontmatter(md) {
  const m = String(md ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fields = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
        i++;
        block.push(lines[i].trim());
      }
      fields[key] = block.filter(Boolean).join(' ').trim();
    } else {
      fields[key] = val.replace(/^["']|["']$/g, '');
    }
  }
  return fields;
}

function readSkillDirs(parentDir, seen, out) {
  let entries;
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const skillPath = path.join(parentDir, ent.name, 'SKILL.md');
    let raw;
    try {
      raw = fs.readFileSync(skillPath, 'utf8');
    } catch {
      continue;
    }
    const fm = parseSkillFrontmatter(raw);
    const name = fm?.name || ent.name;
    if (!name || name === 'treechat' || fm?.['disable-slash-command'] === 'true' || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: cleanLine(fm?.description || '', 110) });
  }
}

function readPluginSkills(pluginsRoot, seen, out) {
  let plugins;
  try {
    plugins = fs.readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of plugins) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const pDir = path.join(pluginsRoot, ent.name);
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(pDir, 'plugin.json'), 'utf8'));
      if (pj?.disabled === true) continue;
    } catch { /* ignore malformed/missing manifest */ }
    readSkillDirs(path.join(pDir, 'skills'), seen, out);
  }
}

// shortcut: scans disk skill roots without reading config.json enablement overrides; plugins disabled only in config.json still appear in autocomplete.
export function listAvailableSkills(workspaceDir = '', homeDir = os.homedir()) {
  const seen = new Set();
  const out = [];
  if (workspaceDir) {
    for (const root of ['.agents', '.agent', '_agents', '_agent']) {
      readSkillDirs(path.join(workspaceDir, root, 'skills'), seen, out);
      readPluginSkills(path.join(workspaceDir, root, 'plugins'), seen, out);
    }
  }
  const globalCfg = path.join(homeDir, '.gemini', 'config');
  readSkillDirs(path.join(globalCfg, 'skills'), seen, out);
  readPluginSkills(path.join(globalCfg, 'plugins'), seen, out);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function excerptAround(text, needle, radius = 320) {
  const raw = String(text ?? '');
  if (!raw) return '';
  if (needle) {
    const idx = raw.toLowerCase().indexOf(needle.toLowerCase());
    if (idx !== -1) {
      const start = Math.max(0, idx - radius);
      const end = Math.min(raw.length, idx + needle.length + radius);
      return `${start > 0 ? '…' : ''}${raw.slice(start, end).trim()}${end < raw.length ? '…' : ''}`;
    }
  }
  return raw.length > radius * 2 ? `${raw.slice(0, radius * 2).trim()}…` : raw.trim();
}

export function buildPrompt({ tree, node, question }) {
  if (node.agyConversationId) return question;
  const ctxParts = [READ_ONLY_NOTE];

  if (!node.parentId) {
    if (node.externalQuote) {
      ctxParts.push('', `Quoted excerpt from the user's main conversation:\n> ${node.externalQuote.replace(/\n/g, '\n> ')}`);
    }
  } else {
    const parent = tree.nodes[node.parentId];
    const trail = getAncestors(tree, node.parentId).map((n) => n.summary).join(' > ');
    ctxParts.push('', 'This is a nested side question in a reading session.', `Topic trail: ${trail}`);
    if (node.anchor && parent) {
      const src = parent.messages.find((m) => m.id === node.anchor.messageId);
      ctxParts.push(`Highlighted text from the parent message:\n> ${node.anchor.exact.replace(/\n/g, '\n> ')}`);
      if (src) ctxParts.push(`Surrounding excerpt:\n${excerptAround(src.content, node.anchor.exact)}`);
    } else if (node.externalQuote) {
      ctxParts.push(`Quoted excerpt from the user's main conversation:\n> ${node.externalQuote.replace(/\n/g, '\n> ')}`);
    } else if (parent?.messages.length) {
      const last = parent.messages[parent.messages.length - 1];
      ctxParts.push(`Parent context:\n${excerptAround(last.content, '')}`);
    }
  }

  // Keep leading /skill slash commands on line 1 so agy expands them natively.
  if (question.trimStart().startsWith('/')) {
    return `${question.trimStart()}\n\n---\nContext:\n${ctxParts.join('\n')}`;
  }
  const heading = node.parentId ? 'Side question:' : node.externalQuote ? 'Question:' : '';
  return heading ? `${ctxParts.join('\n')}\n\n${heading}\n${question}` : `${ctxParts.join('\n')}\n\n${question}`;
}

export function parseStreamLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function formatToolLabel(name, params = {}) {
  const shortPath = (p) => (typeof p === 'string' ? p.split('/').slice(-2).join('/') : '');
  switch (name) {
    case 'read_file':
    case 'view_file':
    case 'sed_file':
      return `Reading ${shortPath(params.Path ?? params.path ?? params.AbsolutePath) || 'file'}`;
    case 'list_dir':
      return `Listing ${shortPath(params.DirectoryPath ?? params.path) || '.'}`;
    case 'grep_search':
      return `Searching "${cleanLine(params.Query ?? params.query ?? '', 28)}"`;
    case 'find_by_name':
      return `Finding "${cleanLine(params.Pattern ?? params.pattern ?? '', 28)}"`;
    case 'run_command':
      return `Running ${cleanLine(params.CommandLine ?? params.command ?? '', 36)}`;
    case 'search_web':
      return `Web search "${cleanLine(params.query ?? '', 28)}"`;
    default:
      return name || 'Working';
  }
}

export function runAgyTurn({ agyBin, cwd, prompt, conversationId, model, onEvent }) {
  // Leading space stops flag parsers from treating a prompt starting with "-" as an option.
  const safePrompt = prompt.startsWith('-') ? ` ${prompt}` : prompt;
  const args = ['-p', safePrompt, '--output-format', 'stream-json', '--print-timeout', '300s'];
  if (conversationId) args.push('--conversation', conversationId);
  if (model) args.push('--model', model);

  const child = spawn(agyBin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let aborted = false;
  let seenConvId = conversationId ?? null;
  let lastStepIndex = null;
  let streamedText = '';
  let resultResponse = null;
  let resultError = null;
  let stderr = '';
  const tools = [];
  const seenToolSteps = new Set();

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const evt = parseStreamLine(line);
    if (!evt) return;
    if (evt.conversation_id) seenConvId = evt.conversation_id;

    if (evt.event === 'step_update' && evt.step_update) {
      const su = evt.step_update;
      if (su.step_type === 'tool' && su.state === 'ACTIVE' && !seenToolSteps.has(su.step_index)) {
        seenToolSteps.add(su.step_index);
        const label = formatToolLabel(su.tool_name, su.tool_info?.parameters);
        tools.push(label);
        onEvent({ type: 'tool', label });
      } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length) {
        const sep = lastStepIndex !== null && lastStepIndex !== su.step_index && streamedText ? '\n\n' : '';
        lastStepIndex = su.step_index;
        const delta = sep + su.text_delta;
        streamedText += delta;
        onEvent({ type: 'delta', delta });
      }
    } else if (evt.event === 'result' && evt.result) {
      if (evt.result.conversation_id) seenConvId = evt.result.conversation_id;
      if (evt.result.status && evt.result.status !== 'SUCCESS') {
        resultError = evt.result.error || `agy exited with status ${evt.result.status}`;
      } else if (typeof evt.result.response === 'string') {
        resultResponse = evt.result.response;
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });

  const promise = new Promise((resolve) => {
    child.on('error', (err) => resolve({ error: err.message, conversationId: seenConvId, tools }));
    child.on('close', (code) => {
      rl.close();
      if (aborted) return resolve({ aborted: true, text: streamedText, conversationId: seenConvId, tools });
      if (resultError) return resolve({ error: resultError, conversationId: seenConvId, tools });
      const text = (resultResponse ?? streamedText).trimEnd();
      if (code !== 0 && !text) {
        return resolve({ error: cleanLine(stderr, 280) || `agy exited with code ${code}`, conversationId: seenConvId, tools });
      }
      resolve({ text: text || '(empty response)', conversationId: seenConvId, tools });
    });
  });

  return {
    promise,
    abort() {
      if (aborted) return;
      aborted = true;
      child.kill('SIGTERM');
    },
  };
}

// shortcut: spawns a tiny separate agy headless call per node's first reply (creating a short entry in agy conversation history); switch to a lightweight model API or prompt tag if history clutter matters.
export async function summarizeNode({ agyBin, question, answer, quote }) {
  const model = process.env.TREECHAT_SUMMARY_MODEL ?? 'gemini-3.5-flash-lite';
  if (!model || model === 'off') return null;
  const prompt = [
    'Write a very brief title summarizing what this Q&A is about.',
    'Rules: 3 to 7 plain words, no quotes, no markdown, no trailing period, do not use any tools.',
    quote ? `Highlighted term: ${cleanLine(quote, 80)}` : '',
    `Question: ${cleanLine(question, 160)}`,
    `Answer excerpt: ${cleanLine(answer, 280)}`,
  ].filter(Boolean).join('\n');

  return new Promise((resolve) => {
    const child = spawn(
      agyBin,
      ['-p', prompt, '--output-format', 'json', '--model', model, '--disable-slash-commands', '--print-timeout', '30s'],
      { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const parsed = parseStreamLine(out);
      const raw = parsed?.response;
      if (typeof raw !== 'string') return resolve(null);
      const cleaned = cleanLine(raw.split('\n')[0].replace(/^["'`*#-]+|["'`*.]+$/g, ''), 64);
      resolve(cleaned || null);
    });
  });
}
