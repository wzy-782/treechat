import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { startApp } from './app.js';

const app = new App({ name: 'TreeChat', version: '0.1.0' }, {});

function applyTheme(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

let navigateHandler = null;
let pendingNavigate = null;

app.onhostcontextchanged = applyTheme;
app.ontoolinput = () => {};
app.ontoolresult = (res) => {
  const sc = res?.structuredContent;
  if (!sc?.treeId) return;
  if (sc.started) wakePoll();
  if (navigateHandler) navigateHandler(sc);
  else pendingNavigate = sc;
};

async function call(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const msg = res.content?.find((c) => c.type === 'text')?.text || `Tool ${name} failed`;
    throw new Error(msg);
  }
  return res?.structuredContent ?? {};
}

// Single-flight adaptive polling keeps concurrent tools/call <= 1 (host cap is 4) and works over SSH with no port forward.
let seq = 0;
let initializedSeq = false;
let inFlight = false;
let pendingWake = false;
let timer = null;
let listener = null;
let summaryTicksLeft = 0;

function schedulePoll(ms) {
  clearTimeout(timer);
  timer = setTimeout(runPoll, ms);
}

function wakePoll() {
  if (!listener) return;
  if (inFlight) pendingWake = true;
  else schedulePoll(60);
}

async function runPoll() {
  if (!listener || inFlight) return;
  inFlight = true;
  let nextMs = 0;
  try {
    const res = await call('treechat_poll', { sinceSeq: seq });
    const prevSeq = seq;
    seq = Number(res.seq ?? seq);
    if (res.reset) {
      listener('snapshot', { runs: res.activeRuns ?? [] });
      if (initializedSeq && prevSeq > 0) listener('resync', {});
    } else {
      for (const item of res.events ?? []) listener(item.event, item.data);
    }
    initializedSeq = true;

    const activeCount = (res.activeRuns ?? []).length;
    const pending = Number(res.pendingSummaries ?? 0);
    if (activeCount > 0) {
      summaryTicksLeft = 25;
      nextMs = 250;
    } else if (pending > 0 && summaryTicksLeft > 0) {
      summaryTicksLeft--;
      nextMs = 1200;
    }
  } catch {
    nextMs = 1500;
  } finally {
    inFlight = false;
    if (pendingWake) {
      pendingWake = false;
      schedulePoll(60);
    } else if (nextMs > 0) {
      schedulePoll(nextMs);
    }
  }
}

const api = {
  health: () => call('treechat_health'),
  listModels: () => call('treechat_list_models'),
  listSkills: (workspaceDir = '') => call('treechat_list_skills', workspaceDir ? { workspaceDir } : {}),
  listTrees: () => call('treechat_list_trees'),
  getTree: (treeId) => call('treechat_get_tree', { treeId }),
  createTree: (body) => call('treechat_create_tree', body),
  deleteTree: (treeId) => call('treechat_delete_tree', { treeId }),
  createBranch: async (treeId, body) => {
    const res = await call('treechat_create_branch', { treeId, ...body });
    if (body.question && body.send !== false) wakePoll();
    return res;
  },
  updateNode: (treeId, nodeId, body) => call('treechat_update_node', { treeId, nodeId, ...body }),
  deleteNode: (treeId, nodeId) => call('treechat_delete_node', { treeId, nodeId }),
  sendMessage: async (treeId, nodeId, content, model = '') => {
    const res = await call('treechat_send_message', { treeId, nodeId, content, ...(model ? { model } : {}) });
    wakePoll();
    return res;
  },
  abortMessage: async (treeId, nodeId) => {
    const res = await call('treechat_abort', { treeId, nodeId });
    wakePoll();
    return res;
  },
  onNavigate(handler) {
    navigateHandler = handler;
    if (pendingNavigate) {
      const target = pendingNavigate;
      pendingNavigate = null;
      handler(target);
    }
  },
  subscribe(handler) {
    listener = handler;
    schedulePoll(0);
    return () => {
      listener = null;
      clearTimeout(timer);
    };
  },
};

(async () => {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
  } catch (err) {
    document.body.textContent = `TreeChat failed to connect to Antigravity host: ${err?.message || err}`;
    return;
  }
  startApp(api);
})();
