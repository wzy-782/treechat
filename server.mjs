import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TreeEngine } from './lib/engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MARKED_FILE = path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.esm.js');
const DATA_FILE = process.env.TREECHAT_DATA_FILE || path.join(__dirname, 'data', 'trees.json');
const HOST = '127.0.0.1';
const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 4317;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

const engine = new TreeEngine({ dataFile: DATA_FILE, defaultModel: process.env.AGY_MODEL || '' });
const sseClients = new Set();

engine.subscribe(({ event, data }) => {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
});

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const activePort = server.address()?.port ?? PORT;
  const host = req.headers.host || `${HOST}:${activePort}`;
  return origin === `http://${host}` || origin === `http://localhost:${activePort}` || origin === `http://127.0.0.1:${activePort}`;
}

function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: engine.getActiveRuns() })}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return;
  }

  if (pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && !isAllowedOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request rejected' });
    try {
      if (req.method === 'GET' && pathname === '/api/health') return sendJson(res, 200, engine.health());
      if (req.method === 'GET' && pathname === '/api/models') return sendJson(res, 200, await engine.listModels());
      if (req.method === 'GET' && pathname === '/api/skills') {
        return sendJson(res, 200, engine.listSkills(url.searchParams.get('workspaceDir') || ''));
      }
      if (req.method === 'GET' && pathname === '/api/trees') return sendJson(res, 200, engine.listTrees());
      if (req.method === 'POST' && pathname === '/api/trees') return sendJson(res, 201, engine.createTree(await readJson(req)));

      let m;
      if ((m = pathname.match(/^\/api\/trees\/([^/]+)$/))) {
        const treeId = decodeURIComponent(m[1]);
        if (req.method === 'GET') return sendJson(res, 200, engine.getTree(treeId));
        if (req.method === 'DELETE') return sendJson(res, 200, engine.deleteTree(treeId));
      }
      if (req.method === 'POST' && (m = pathname.match(/^\/api\/trees\/([^/]+)\/nodes$/))) {
        return sendJson(res, 201, engine.createBranch(decodeURIComponent(m[1]), await readJson(req)));
      }
      if ((m = pathname.match(/^\/api\/trees\/([^/]+)\/nodes\/([^/]+)$/))) {
        const [, tid, nid] = m.map(decodeURIComponent);
        if (req.method === 'PATCH') return sendJson(res, 200, engine.updateNode(tid, nid, await readJson(req)));
        if (req.method === 'DELETE') return sendJson(res, 200, engine.deleteNode(tid, nid));
      }
      if (req.method === 'POST' && (m = pathname.match(/^\/api\/trees\/([^/]+)\/nodes\/([^/]+)\/messages$/))) {
        const [, tid, nid] = m.map(decodeURIComponent);
        const body = await readJson(req);
        return sendJson(res, 202, engine.sendMessage(tid, nid, body.content, body.model));
      }
      if (req.method === 'POST' && (m = pathname.match(/^\/api\/trees\/([^/]+)\/nodes\/([^/]+)\/abort$/))) {
        const [, tid, nid] = m.map(decodeURIComponent);
        return sendJson(res, 200, engine.abort(tid, nid));
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
  if (pathname === '/vendor/marked.esm.js') return serveStatic(res, MARKED_FILE);
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  serveStatic(res, resolved);
});

server.listen(PORT, HOST, () => {
  const actualPort = server.address()?.port ?? PORT;
  const { agyBin } = engine.health();
  console.log(`TreeChat listening on http://${HOST}:${actualPort}`);
  console.log(`agy binary: ${agyBin ?? 'NOT FOUND'}`);
  console.log(`data file:  ${DATA_FILE}`);
});

function shutdown() {
  engine.abortAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
