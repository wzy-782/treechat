export function getAncestorIds(tree, nodeId) {
  const ids = new Set();
  let cur = tree?.nodes?.[nodeId];
  while (cur && !ids.has(cur.id)) {
    ids.add(cur.id);
    cur = cur.parentId ? tree.nodes[cur.parentId] : null;
  }
  return ids;
}

export function getAncestorList(tree, nodeId) {
  const list = [];
  const seen = new Set();
  let cur = tree?.nodes?.[nodeId];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    list.push(cur);
    cur = cur.parentId ? tree.nodes[cur.parentId] : null;
  }
  return list.reverse();
}

function commonSuffixLen(a, b) {
  let n = 0;
  const max = Math.min(a.length, b.length);
  while (n < max && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefixLen(a, b) {
  let n = 0;
  const max = Math.min(a.length, b.length);
  while (n < max && a[n] === b[n]) n++;
  return n;
}

export function resolveAnchor(fullText, anchor) {
  const exact = anchor?.exact;
  if (!fullText || !exact) return null;
  const startHint = Number.isInteger(anchor.start) ? anchor.start : 0;
  const endHint = Number.isInteger(anchor.end) ? anchor.end : startHint + exact.length;
  if (fullText.slice(startHint, endHint) === exact) {
    return { start: startHint, end: endHint };
  }
  const hits = [];
  let from = 0;
  while (from <= fullText.length) {
    const idx = fullText.indexOf(exact, from);
    if (idx === -1) break;
    hits.push(idx);
    from = idx + 1;
  }
  if (!hits.length) return null;
  if (hits.length === 1) return { start: hits[0], end: hits[0] + exact.length };

  const prefix = anchor.prefix ?? '';
  const suffix = anchor.suffix ?? '';
  let best = hits[0];
  let bestScore = -1;
  for (const idx of hits) {
    const left = fullText.slice(Math.max(0, idx - prefix.length), idx);
    const right = fullText.slice(idx + exact.length, idx + exact.length + suffix.length);
    const score = commonSuffixLen(left, prefix) + commonPrefixLen(right, suffix);
    if (score > bestScore || (score === bestScore && Math.abs(idx - startHint) < Math.abs(best - startHint))) {
      bestScore = score;
      best = idx;
    }
  }
  return { start: best, end: best + exact.length };
}

// Splits potentially overlapping anchor ranges into sorted disjoint segments for safe DOM wrapping.
export function splitAnchorSegments(items) {
  if (!items.length) return [];
  const points = [...new Set(items.flatMap((it) => [it.start, it.end]))].sort((a, b) => a - b);
  const segments = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i];
    const end = points[i + 1];
    if (end <= start) continue;
    const owners = items.filter((it) => it.start <= start && it.end >= end).map((it) => it.node);
    if (owners.length) segments.push({ start, end, nodes: owners });
  }
  return segments;
}

export function layoutTree(tree, { nodeW = 224, nodeH = 76, gapX = 52, gapY = 16 } = {}) {
  const positions = {};
  const edges = [];
  if (!tree?.rootId || !tree.nodes?.[tree.rootId]) {
    return { positions, edges, width: 0, height: 0 };
  }
  const heights = {};
  const visited = new Set();

  function measure(id) {
    if (visited.has(id) || !tree.nodes[id]) return 0;
    visited.add(id);
    const kids = (tree.nodes[id].childrenIds ?? []).filter((cid) => tree.nodes[cid] && !visited.has(cid));
    if (!kids.length) {
      heights[id] = nodeH;
      return nodeH;
    }
    const total = kids.reduce((sum, cid) => sum + measure(cid), 0) + gapY * (kids.length - 1);
    heights[id] = Math.max(nodeH, total);
    return heights[id];
  }

  let maxX = 0;
  let maxY = 0;
  const placed = new Set();

  function place(id, depth, topY) {
    if (placed.has(id) || !tree.nodes[id]) return;
    placed.add(id);
    const h = heights[id] ?? nodeH;
    const x = depth * (nodeW + gapX);
    const y = topY + (h - nodeH) / 2;
    positions[id] = { x, y, w: nodeW, h: nodeH, depth };
    maxX = Math.max(maxX, x + nodeW);
    maxY = Math.max(maxY, y + nodeH);

    let cursorY = topY;
    for (const cid of tree.nodes[id].childrenIds ?? []) {
      if (!tree.nodes[cid] || placed.has(cid)) continue;
      edges.push({ from: id, to: cid });
      place(cid, depth + 1, cursorY);
      cursorY += (heights[cid] ?? nodeH) + gapY;
    }
  }

  measure(tree.rootId);
  place(tree.rootId, 0, 0);
  return { positions, edges, width: maxX, height: maxY };
}

export function countOpenDescendants(tree) {
  const counts = {};
  if (!tree?.rootId || !tree.nodes?.[tree.rootId]) return counts;
  const visited = new Set();

  function walk(id) {
    if (visited.has(id) || !tree.nodes[id]) return 0;
    visited.add(id);
    let openKids = 0;
    for (const cid of tree.nodes[id].childrenIds ?? []) {
      const child = tree.nodes[cid];
      if (!child || visited.has(cid)) continue;
      openKids += (child.status !== 'understood' ? 1 : 0) + walk(cid);
    }
    counts[id] = openKids;
    return openKids;
  }

  walk(tree.rootId);
  return counts;
}

export function filterTreeNodes(tree, { query = '', openOnly = false } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const active = Boolean(q || openOnly);
  const matched = new Set();
  const visible = new Set();
  if (!tree?.nodes) return { active, matched, visible };

  for (const node of Object.values(tree.nodes)) {
    if (!active) {
      matched.add(node.id);
      visible.add(node.id);
      continue;
    }
    if (openOnly && node.status === 'understood') continue;
    if (q) {
      const haystack = [
        node.summary,
        node.anchor?.exact,
        node.externalQuote,
        ...(node.messages ?? []).map((m) => m.content),
      ]
        .filter(Boolean)
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(q)) continue;
    }
    matched.add(node.id);
    for (const ancId of getAncestorIds(tree, node.id)) visible.add(ancId);
  }
  return { active, matched, visible };
}

export function exportTreeMarkdown(tree) {
  if (!tree?.rootId || !tree.nodes?.[tree.rootId]) return '';
  const lines = [`# ${tree.title || 'TreeChat'}`, '', `Workspace: \`${tree.workspaceDir || ''}\``];
  const seen = new Set();

  function walk(id, depth) {
    if (seen.has(id)) return;
    const node = tree.nodes[id];
    if (!node) return;
    seen.add(id);
    const level = Math.min(6, depth + 2);
    const box = node.status === 'understood' ? '[x]' : '[ ]';
    lines.push('', `${'#'.repeat(level)} ${box} ${node.summary}`);
    if (node.anchor?.exact) {
      lines.push('', `> Highlighted from parent: ${node.anchor.exact.replace(/\n/g, '\n> ')}`);
    } else if (node.externalQuote) {
      lines.push('', `> Quoted from chat: ${node.externalQuote.replace(/\n/g, '\n> ')}`);
    }
    for (const m of node.messages ?? []) {
      const speaker = m.role === 'user' ? 'You' : 'Assistant';
      lines.push('', `**${speaker}:**`, '', String(m.content ?? '').trim());
    }
    for (const cid of node.childrenIds ?? []) walk(cid, depth + 1);
  }

  walk(tree.rootId, 0);
  return `${lines.join('\n').trimEnd()}\n`;
}

const EFFORT_ORDER = ['None', 'Low', 'Medium', 'High', 'XHigh', 'Max'];
const EFFORT_RE = /^(.+?)\s+\((None|Low|Medium|High|XHigh|Max)\)$/i;

export function groupModels(models = []) {
  const groups = [];
  const byBase = new Map();
  for (const m of models) {
    if (!m?.id || !m?.label) continue;
    const match = m.label.match(EFFORT_RE);
    if (!match) {
      if (!byBase.has(m.label)) {
        const g = { base: m.label, id: m.id, efforts: [] };
        byBase.set(m.label, g);
        groups.push(g);
      }
      continue;
    }
    const base = match[1].trim();
    const rawEff = match[2].toLowerCase();
    const effort = EFFORT_ORDER.find((e) => e.toLowerCase() === rawEff) ?? match[2];
    let g = byBase.get(base);
    if (!g) {
      g = { base, id: null, efforts: [] };
      byBase.set(base, g);
      groups.push(g);
    }
    if (!g.efforts.some((e) => e.effort === effort)) g.efforts.push({ effort, id: m.id });
  }
  for (const g of groups) {
    g.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
  }
  return groups;
}

export function pickDefaultEffort(efforts, preferred = '') {
  if (!efforts?.length) return '';
  if (preferred && efforts.some((e) => e.effort === preferred)) return preferred;
  for (const fallback of ['High', 'Medium', 'Low']) {
    if (efforts.some((e) => e.effort === fallback)) return fallback;
  }
  return efforts[0].effort;
}

export function resolveGroupedModel(groups, base, effort) {
  if (!base) return '';
  const g = groups.find((x) => x.base === base);
  if (!g) return '';
  if (!g.efforts.length) return g.id || '';
  const hit = g.efforts.find((e) => e.effort === effort) ?? g.efforts[0];
  return hit?.id || '';
}
