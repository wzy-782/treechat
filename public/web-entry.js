import { startApp } from './app.js';

async function requestJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const api = {
  health: () => requestJson('/api/health'),
  listModels: () => requestJson('/api/models'),
  listSkills: (workspaceDir = '') => requestJson(`/api/skills?workspaceDir=${encodeURIComponent(workspaceDir)}`),
  listTrees: () => requestJson('/api/trees'),
  getTree: (id) => requestJson(`/api/trees/${encodeURIComponent(id)}`),
  createTree: (body) => requestJson('/api/trees', { method: 'POST', body: JSON.stringify(body) }),
  deleteTree: (id) => requestJson(`/api/trees/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  createBranch: (tid, body) => requestJson(`/api/trees/${encodeURIComponent(tid)}/nodes`, { method: 'POST', body: JSON.stringify(body) }),
  updateNode: (tid, nid, body) => requestJson(`/api/trees/${encodeURIComponent(tid)}/nodes/${encodeURIComponent(nid)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteNode: (tid, nid) => requestJson(`/api/trees/${encodeURIComponent(tid)}/nodes/${encodeURIComponent(nid)}`, { method: 'DELETE' }),
  sendMessage: (tid, nid, content, model = '') => requestJson(`/api/trees/${encodeURIComponent(tid)}/nodes/${encodeURIComponent(nid)}/messages`, { method: 'POST', body: JSON.stringify({ content, model }) }),
  abortMessage: (tid, nid) => requestJson(`/api/trees/${encodeURIComponent(tid)}/nodes/${encodeURIComponent(nid)}/abort`, { method: 'POST' }),
  subscribe(handler) {
    const es = new EventSource('/api/events');
    for (const evt of ['snapshot', 'node:start', 'node:tool', 'node:delta', 'node:done', 'node:summary']) {
      es.addEventListener(evt, (e) => handler(evt, JSON.parse(e.data)));
    }
    return () => es.close();
  },
};

startApp(api);
