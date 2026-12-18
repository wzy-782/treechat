import { marked } from '/vendor/marked.esm.js';
import {
  countOpenDescendants,
  exportTreeMarkdown,
  filterTreeNodes,
  getAncestorIds,
  getAncestorList,
  groupModels,
  layoutTree,
  pickDefaultEffort,
  resolveAnchor,
  resolveGroupedModel,
  splitAnchorSegments,
} from '/core.js';

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const renderer = new marked.Renderer();
renderer.html = ({ text }) => escHtml(text);
renderer.image = ({ href, text }) => escHtml(text || href || '');
renderer.link = function ({ href, title, tokens }) {
  const label = this.parser.parseInline(tokens);
  const raw = String(href ?? '');
  if (raw.startsWith('file://')) {
    let filePath = raw.slice('file://'.length);
    try { filePath = decodeURIComponent(filePath); } catch { /* keep raw */ }
    return `<span role="button" tabindex="0" class="file-link" data-path="${escHtml(filePath)}" title="Copy path: ${escHtml(filePath)}">${label}</span>`;
  }
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
      const t = title ? ` title="${escHtml(title)}"` : '';
      return `<a href="${escHtml(u.href)}"${t} target="_blank" rel="noopener noreferrer">${label}</a>`;
    }
  } catch { /* fall through to inert span */ }
  return `<span>${label}</span>`;
};
marked.setOptions({ renderer, gfm: true, breaks: false });

const renderMarkdown = (text) => marked.parse(String(text ?? ''));
const isNarrow = () => window.innerWidth < 760;
const runKey = (tid, nid) => `${tid}:${nid}`;

function copyText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  fallbackCopy(text);
  return Promise.resolve();
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
}

// Two-click inline confirmation avoids window.confirm(), which sandboxed MCP App iframes may suppress.
function withInlineConfirm(btn, defaultLabel, action) {
  let timer = null;
  const reset = () => {
    clearTimeout(timer);
    timer = null;
    btn.dataset.armed = '';
    btn.textContent = defaultLabel;
    btn.classList.remove('btn-danger');
  };
  btn.addEventListener('click', () => {
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Confirm?';
      btn.classList.add('btn-danger');
      timer = setTimeout(reset, 3000);
      return;
    }
    reset();
    action();
  });
  return reset;
}

export function startApp(api) {
  const $ = (id) => document.getElementById(id);
  const els = {
    workspace: $('workspace'),
    backdrop: $('drawer-backdrop'),
    toggleTreeBtn: $('toggle-tree-btn'),
    treeCountBadge: $('tree-count-badge'),
    closeTreeBtn: $('close-tree-btn'),
    treeSelect: $('tree-select'),
    newTreeBtn: $('new-tree-btn'),
    deleteTreeBtn: $('delete-tree-btn'),
    exportMdBtn: $('export-md-btn'),
    topbarMapBtn: $('topbar-map-btn'),
    workspaceBadge: $('workspace-badge'),
    agyStatus: $('agy-status'),
    treePane: $('tree-pane'),
    modeListBtn: $('mode-list-btn'),
    modeMapBtn: $('mode-map-btn'),
    treeStats: $('tree-stats'),
    zoomControls: $('zoom-controls'),
    legendHint: $('legend-hint'),
    treeFilterBar: $('tree-filter-bar'),
    treeSearch: $('tree-search'),
    openOnlyBtn: $('open-only-btn'),
    treeListWrap: $('tree-list-wrap'),
    treeCanvasWrap: $('tree-canvas-wrap'),
    treeViewport: $('tree-viewport'),
    treeEdges: $('tree-edges'),
    treeNodes: $('tree-nodes'),
    zoomIn: $('zoom-in-btn'),
    zoomOut: $('zoom-out-btn'),
    zoomFit: $('zoom-fit-btn'),
    zoomLabel: $('zoom-label'),
    splitter: $('splitter'),
    emptyState: $('empty-state'),
    emptyNewBtn: $('empty-new-btn'),
    nodeView: $('node-view'),
    breadcrumbs: $('breadcrumbs'),
    summaryInput: $('node-summary-input'),
    addBranchBtn: $('add-branch-btn'),
    toggleStatusBtn: $('toggle-status-btn'),
    deleteNodeBtn: $('delete-node-btn'),
    anchorCallout: $('anchor-callout'),
    anchorCalloutText: $('anchor-callout-text'),
    messages: $('messages'),
    composer: $('composer'),
    composerInput: $('composer-input'),
    skillMenu: $('skill-menu'),
    modelSelect: $('model-select'),
    effortSelect: $('effort-select'),
    sendBtn: $('send-btn'),
    stopBtn: $('stop-btn'),
    popover: $('branch-popover'),
    popoverTrigger: $('popover-trigger'),
    popoverForm: $('popover-form'),
    popoverQuote: $('popover-quote'),
    popoverInput: $('popover-input'),
    popoverCancel: $('popover-cancel'),
    overlapPopover: $('overlap-popover'),
    dialog: $('new-tree-dialog'),
    dialogForm: $('new-tree-form'),
    dialogDir: $('new-tree-dir'),
    dialogTitle: $('new-tree-title'),
    dialogError: $('new-tree-error'),
    dialogCancel: $('new-tree-cancel'),
    toast: $('toast'),
  };

  const state = {
    homeDir: '',
    trees: [],
    tree: null,
    activeNodeId: null,
    runs: new Map(), // `${treeId}:${nodeId}` -> { text, tools }
    collapsed: new Set(),
    filterQuery: '',
    openOnly: false,
    modelGroups: [],
    selectedBase: '',
    selectedEffort: '',
    selectedModel: '',
    skills: [],
    skillsWorkspace: null,
    skillMatches: [],
    skillIndex: 0,
    treeMode: 'list', // 'list' | 'map'
    drawerOpen: false, // narrow screens
    sidebarCollapsed: false, // wide screens
    layout: null,
    view: { x: 24, y: 24, scale: 1 },
    pendingAnchor: null,
    pulseNodeId: null,
    streamRaf: null,
  };

  const activeNode = () => state.tree?.nodes?.[state.activeNodeId] ?? null;

  let toastTimer;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 2200);
  }

  function upsertMessage(node, msg) {
    if (!node || !msg) return;
    if (!node.messages.some((m) => m.id === msg.id)) node.messages.push(msg);
  }

  function syncPaneVisibility(shouldFitMap = false) {
    const narrow = isNarrow();
    const isMap = state.treeMode === 'map';
    els.workspace.classList.toggle('tree-open', narrow && Boolean(state.tree) && state.drawerOpen);
    els.workspace.classList.toggle('tree-collapsed', !state.tree || (!narrow && state.sidebarCollapsed));
    els.treePane.classList.toggle('mode-list', !isMap);
    els.treePane.classList.toggle('mode-map', isMap);
    els.treeFilterBar.hidden = isMap;
    els.treeListWrap.hidden = isMap;
    els.treeCanvasWrap.hidden = !isMap;
    els.zoomControls.hidden = !isMap;
    els.modeListBtn.classList.toggle('is-active', !isMap);
    els.modeListBtn.setAttribute('aria-selected', String(!isMap));
    els.modeMapBtn.classList.toggle('is-active', isMap);
    els.modeMapBtn.setAttribute('aria-selected', String(isMap));
    els.legendHint.textContent = isMap ? 'Scroll zoom · Drag pan' : 'Click to jump';
    const visible = narrow ? state.drawerOpen : !state.sidebarCollapsed;
    els.toggleTreeBtn.classList.toggle('is-active', visible && !isMap);
    els.topbarMapBtn.classList.toggle('is-active', visible && isMap);
    if (isMap && visible && shouldFitMap) requestAnimationFrame(() => fitTree());
  }

  function setTreeMode(mode, shouldFit = true) {
    state.treeMode = mode;
    els.treePane.style.width = '';
    syncPaneVisibility(shouldFit);
    if (mode === 'map') renderMap(shouldFit);
  }

  function closeDrawerIfNarrow() {
    if (isNarrow() && state.drawerOpen) {
      state.drawerOpen = false;
      syncPaneVisibility(false);
    }
  }

  function renderTopbar() {
    els.treeSelect.innerHTML = '';
    if (!state.trees.length) {
      const opt = document.createElement('option');
      opt.textContent = 'TreeChat';
      opt.value = '';
      els.treeSelect.append(opt);
      els.treeSelect.disabled = true;
    } else {
      els.treeSelect.disabled = false;
      for (const t of state.trees) {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = `${t.title} (${t.nodeCount})`;
        if (state.tree?.id === t.id) opt.selected = true;
        els.treeSelect.append(opt);
      }
    }
    const hasTree = Boolean(state.tree);
    els.deleteTreeBtn.hidden = !hasTree;
    els.exportMdBtn.hidden = !hasTree;
    els.topbarMapBtn.hidden = !hasTree;
    els.workspaceBadge.hidden = !hasTree;
    if (hasTree) {
      const count = Object.keys(state.tree.nodes).length;
      els.treeCountBadge.textContent = String(count);
      els.treeCountBadge.hidden = false;
      const shortDir = state.tree.workspaceDir.split('/').filter(Boolean).slice(-1)[0] || state.tree.workspaceDir;
      els.workspaceBadge.textContent = shortDir;
      els.workspaceBadge.title = state.tree.workspaceDir;
    } else {
      els.treeCountBadge.hidden = true;
    }
  }

  function applyViewport() {
    els.treeViewport.setAttribute('transform', `translate(${state.view.x} ${state.view.y}) scale(${state.view.scale})`);
    els.zoomLabel.textContent = `${Math.round(state.view.scale * 100)}%`;
  }

  function fitTree() {
    if (!state.layout?.width) return;
    const rect = els.treeCanvasWrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = 24;
    const scale = Math.max(0.25, Math.min(1.0, (rect.width - pad * 2) / state.layout.width, (rect.height - pad * 2) / state.layout.height));
    state.view.scale = scale;
    state.view.x = Math.round((rect.width - state.layout.width * scale) / 2);
    state.view.y = Math.round((rect.height - state.layout.height * scale) / 2);
    applyViewport();
  }

  function panIntoView(nodeId) {
    if (state.treeMode !== 'map') return;
    const pos = state.layout?.positions?.[nodeId];
    if (!pos) return;
    const rect = els.treeCanvasWrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = 20;
    const left = pos.x * state.view.scale + state.view.x;
    const right = (pos.x + pos.w) * state.view.scale + state.view.x;
    const top = pos.y * state.view.scale + state.view.y;
    const bottom = (pos.y + pos.h) * state.view.scale + state.view.y;
    if (right > rect.width - pad) state.view.x -= right - (rect.width - pad);
    if (left < pad) state.view.x += pad - left;
    if (bottom > rect.height - pad) state.view.y -= bottom - (rect.height - pad);
    if (top < pad) state.view.y += pad - top;
    applyViewport();
  }

  function renderTreeList(ancestors, openDesc) {
    els.treeListWrap.innerHTML = '';
    if (!state.tree) return;
    const filter = filterTreeNodes(state.tree, { query: state.filterQuery, openOnly: state.openOnly });
    if (filter.active && !filter.visible.size) {
      const empty = document.createElement('div');
      empty.className = 'tree-list-empty';
      empty.textContent = state.openOnly && !state.filterQuery ? 'All branches marked done.' : 'No matching branches.';
      els.treeListWrap.append(empty);
      return;
    }
    const seen = new Set();

    const walk = (nid, depth) => {
      if (seen.has(nid)) return;
      if (filter.active && !filter.visible.has(nid)) return;
      const node = state.tree.nodes[nid];
      if (!node) return;
      seen.add(nid);
      const kids = (node.childrenIds ?? []).filter((cid) => state.tree.nodes[cid] && (!filter.active || filter.visible.has(cid)));
      const isCollapsed = !filter.active && state.collapsed.has(nid);
      const isRunning = state.runs.has(runKey(state.tree.id, nid));

      const row = document.createElement('div');
      const cls = ['tree-row'];
      if (nid === state.activeNodeId) cls.push('is-active');
      else if (ancestors.has(nid)) cls.push('is-ancestor');
      if (filter.active && !filter.matched.has(nid)) cls.push('is-context-only');
      row.className = cls.join(' ');
      row.style.paddingLeft = `${6 + depth * 14}px`;
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-selected', String(nid === state.activeNodeId));
      row.title = node.anchor?.exact ? `${node.summary}\n"${node.anchor.exact}"` : node.summary;

      const chev = document.createElement('button');
      chev.type = 'button';
      chev.className = `tree-chevron${kids.length ? '' : ' is-leaf'}`;
      chev.textContent = isCollapsed ? '▸' : '▾';
      chev.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.collapsed.has(nid)) state.collapsed.delete(nid);
        else state.collapsed.add(nid);
        renderTree(false);
      });

      const dot = document.createElement('i');
      dot.className = `dot ${isRunning ? 'dot-running' : node.status === 'understood' ? 'dot-understood' : 'dot-open'}`;

      const label = document.createElement('span');
      label.className = 'tree-row-label';
      label.textContent = node.summary;

      row.append(chev, dot, label);

      const subOpen = openDesc[nid] ?? 0;
      if (subOpen > 0) {
        const badge = document.createElement('span');
        badge.className = 'tree-row-open';
        badge.textContent = String(subOpen);
        badge.title = `${subOpen} open child branch${subOpen === 1 ? '' : 'es'}`;
        row.append(badge);
      }

      const meta = document.createElement('span');
      meta.className = 'tree-row-meta';
      meta.textContent = `${node.messages.length}m`;
      row.append(meta);

      row.addEventListener('click', () => {
        selectNode(nid);
        closeDrawerIfNarrow();
      });
      els.treeListWrap.append(row);

      if (!isCollapsed) for (const cid of kids) walk(cid, depth + 1);
    };

    walk(state.tree.rootId, 0);
  }

  function renderMap(shouldFit = false, openDesc = countOpenDescendants(state.tree)) {
    els.treeEdges.innerHTML = '';
    els.treeNodes.innerHTML = '';
    if (!state.tree) return;
    const layout = layoutTree(state.tree, { nodeW: 204, nodeH: 68, gapX: 44, gapY: 14 });
    state.layout = layout;
    const ancestors = getAncestorIds(state.tree, state.activeNodeId);
    const SVG_NS = 'http://www.w3.org/2000/svg';

    for (const edge of layout.edges) {
      const a = layout.positions[edge.from];
      const b = layout.positions[edge.to];
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const mx = (x1 + x2) / 2;
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`);
      const child = state.tree.nodes[edge.to];
      const cls = ['tree-edge'];
      if (ancestors.has(edge.from) && ancestors.has(edge.to)) cls.push('is-active-path');
      else if (child?.status === 'understood') cls.push('is-understood');
      path.setAttribute('class', cls.join(' '));
      els.treeEdges.append(path);
    }

    for (const [nid, pos] of Object.entries(layout.positions)) {
      const node = state.tree.nodes[nid];
      const fo = document.createElementNS(SVG_NS, 'foreignObject');
      fo.setAttribute('x', pos.x);
      fo.setAttribute('y', pos.y);
      fo.setAttribute('width', pos.w);
      fo.setAttribute('height', pos.h);

      const card = document.createElement('div');
      const isRunning = state.runs.has(runKey(state.tree.id, nid));
      const cls = ['node-card'];
      if (nid === state.activeNodeId) cls.push('is-active');
      else if (ancestors.has(nid)) cls.push('is-ancestor');
      if (node.status === 'understood') cls.push('is-understood');
      card.className = cls.join(' ');
      card.dataset.nodeId = nid;

      const top = document.createElement('div');
      top.className = 'node-card-top';
      const dot = document.createElement('i');
      dot.className = `dot ${isRunning ? 'dot-running' : node.status === 'understood' ? 'dot-understood' : 'dot-open'}`;
      top.append(dot);
      if (node.anchor?.exact) {
        const q = document.createElement('span');
        q.className = 'node-card-quote';
        q.textContent = `"${node.anchor.exact}"`;
        q.title = node.anchor.exact;
        top.append(q);
      } else {
        const tag = document.createElement('span');
        tag.textContent = node.parentId ? 'Branch' : 'Root';
        tag.style.flex = '1';
        top.append(tag);
      }
      const subOpen = openDesc[nid] ?? 0;
      if (subOpen > 0) {
        const badge = document.createElement('span');
        badge.className = 'tree-row-open';
        badge.textContent = `${subOpen} open`;
        badge.title = `${subOpen} open child branch${subOpen === 1 ? '' : 'es'}`;
        top.append(badge);
      }
      const count = document.createElement('span');
      count.textContent = `${node.messages.length}m`;
      top.append(count);

      const sum = document.createElement('div');
      sum.className = 'node-card-summary';
      sum.textContent = node.summary;
      sum.title = node.summary;

      card.append(top, sum);
      card.addEventListener('click', (e) => {
        e.stopPropagation();
        selectNode(nid);
        closeDrawerIfNarrow();
      });
      fo.append(card);
      els.treeNodes.append(fo);
    }

    if (shouldFit) fitTree();
    else applyViewport();
  }

  function renderTree(shouldFit = false) {
    if (!state.tree) {
      els.treeStats.textContent = '';
      els.treeListWrap.innerHTML = '';
      els.treeEdges.innerHTML = '';
      els.treeNodes.innerHTML = '';
      return;
    }
    const nodes = Object.values(state.tree.nodes);
    const openCount = nodes.filter((n) => n.status !== 'understood').length;
    els.treeStats.textContent = `${nodes.length} · ${openCount} open`;
    const ancestors = getAncestorIds(state.tree, state.activeNodeId);
    const openDesc = countOpenDescendants(state.tree);
    renderTreeList(ancestors, openDesc);
    if (state.treeMode === 'map') renderMap(shouldFit, openDesc);
  }

  function renderHeader() {
    const node = activeNode();
    if (!node) return;
    const trail = getAncestorList(state.tree, node.id);
    els.breadcrumbs.innerHTML = '';
    trail.forEach((n, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.textContent = '›';
        els.breadcrumbs.append(sep);
      }
      if (idx < trail.length - 1) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'crumb-btn';
        btn.textContent = n.summary;
        btn.title = n.summary;
        btn.addEventListener('click', () => selectNode(n.id, idx === trail.length - 2 ? node.id : null));
        els.breadcrumbs.append(btn);
      } else {
        const span = document.createElement('span');
        span.className = 'crumb-current';
        span.textContent = n.summary;
        span.title = n.summary;
        els.breadcrumbs.append(span);
      }
    });

    if (document.activeElement !== els.summaryInput) els.summaryInput.value = node.summary;
    const understood = node.status === 'understood';
    els.toggleStatusBtn.textContent = understood ? '✓ Done' : 'Mark done';
    els.toggleStatusBtn.classList.toggle('btn-ok', understood);
    els.deleteNodeBtn.hidden = !node.parentId;
    resetDeleteNode();

    const calloutLabel = els.anchorCallout.querySelector('.anchor-callout-label');
    const calloutJump = els.anchorCallout.querySelector('.anchor-callout-jump');
    if (node.parentId && node.anchor?.exact) {
      els.anchorCallout.hidden = false;
      els.anchorCallout.classList.remove('is-static');
      calloutLabel.textContent = 'From parent';
      calloutJump.hidden = false;
      els.anchorCalloutText.textContent = node.anchor.exact;
      els.anchorCallout.title = node.anchor.exact;
    } else if (node.externalQuote) {
      els.anchorCallout.hidden = false;
      els.anchorCallout.classList.add('is-static');
      calloutLabel.textContent = 'From chat';
      calloutJump.hidden = true;
      els.anchorCalloutText.textContent = node.externalQuote;
      els.anchorCallout.title = node.externalQuote;
    } else {
      els.anchorCallout.hidden = true;
    }
  }

  function applyAnchors(bodyEl, children) {
    if (!children.length) return;
    const fullText = bodyEl.textContent || '';
    const resolved = [];
    for (const child of children) {
      const span = resolveAnchor(fullText, child.anchor);
      if (span) resolved.push({ node: child, ...span });
    }
    const segments = splitAnchorSegments(resolved);
    if (!segments.length) return;

    const textNodes = [];
    const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
    let offset = 0;
    let cur;
    while ((cur = walker.nextNode())) {
      const len = cur.nodeValue.length;
      if (len > 0) textNodes.push({ node: cur, start: offset, end: offset + len });
      offset += len;
    }

    for (const tn of textNodes) {
      const hits = segments.filter((s) => s.start < tn.end && s.end > tn.start);
      if (!hits.length) continue;
      const frag = document.createDocumentFragment();
      let cursor = tn.start;
      for (const seg of hits) {
        const s = Math.max(seg.start, tn.start);
        const e = Math.min(seg.end, tn.end);
        if (s > cursor) frag.append(document.createTextNode(tn.node.nodeValue.slice(cursor - tn.start, s - tn.start)));
        const a = document.createElement('a');
        a.href = `#node-${seg.nodes[0].id}`;
        const allUnderstood = seg.nodes.every((n) => n.status === 'understood');
        const pulse = seg.nodes.some((n) => n.id === state.pulseNodeId);
        a.className = `branch-anchor${allUnderstood ? ' is-understood' : ''}${pulse ? ' is-pulsing' : ''}`;
        a.dataset.nodeIds = seg.nodes.map((n) => n.id).join(',');
        a.title = seg.nodes.length === 1
          ? `Open side question: ${seg.nodes[0].summary}`
          : `${seg.nodes.length} side questions — click to choose`;
        a.textContent = tn.node.nodeValue.slice(s - tn.start, e - tn.start);
        frag.append(a);
        cursor = e;
      }
      if (cursor < tn.end) frag.append(document.createTextNode(tn.node.nodeValue.slice(cursor - tn.start)));
      tn.node.parentNode.replaceChild(frag, tn.node);
    }
  }

  function renderComposerState() {
    const running = Boolean(state.tree && state.activeNodeId && state.runs.has(runKey(state.tree.id, state.activeNodeId)));
    els.sendBtn.disabled = running;
    els.stopBtn.hidden = !running;
  }

  function syncToolsDetails(tools, { active = false, existing = null } = {}) {
    let details = existing;
    if (!details) {
      details = document.createElement('details');
      details.className = 'msg-tools-wrap';
      details.innerHTML = '<summary class="msg-tools-summary"><i class="dot dot-running" hidden></i><span class="msg-tools-summary-text"></span></summary><div class="msg-tools"></div>';
    }
    details.hidden = !tools.length;
    if (!tools.length) return details;

    const dot = details.querySelector('.dot');
    const textEl = details.querySelector('.msg-tools-summary-text');
    const listEl = details.querySelector('.msg-tools');
    dot.hidden = !active;
    const count = `${tools.length} step${tools.length === 1 ? '' : 's'}`;
    textEl.textContent = active ? `${tools[tools.length - 1]}${tools.length > 1 ? ` (${count})` : ''}` : `Used ${count}`;

    for (let i = listEl.children.length; i < tools.length; i++) {
      const pill = document.createElement('span');
      pill.className = 'tool-pill';
      pill.textContent = tools[i];
      pill.title = tools[i];
      listEl.append(pill);
    }
    return details;
  }

  function syncStreamingBubble() {
    const existing = document.getElementById('streaming-msg');
    const run = state.tree && state.activeNodeId ? state.runs.get(runKey(state.tree.id, state.activeNodeId)) : null;
    if (!run) {
      existing?.remove();
      return;
    }
    let wrap = existing;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'streaming-msg';
      wrap.className = 'msg msg-assistant';
      const details = syncToolsDetails([], { active: true });
      const body = document.createElement('div');
      body.className = 'msg-body';
      wrap.append(details, body);
      els.messages.querySelector('.messages-empty')?.remove();
      els.messages.append(wrap);
    }
    syncToolsDetails(run.tools, { active: !run.text, existing: wrap.querySelector('.msg-tools-wrap') });
    const bodyEl = wrap.querySelector('.msg-body');
    if (run.text) bodyEl.innerHTML = renderMarkdown(run.text);
    else if (run.tools.length) bodyEl.innerHTML = '';
    else bodyEl.innerHTML = '<span class="streaming-indicator"><i class="dot dot-running"></i>Thinking…</span>';
  }

  function scheduleStreamRender() {
    if (state.streamRaf) return;
    state.streamRaf = requestAnimationFrame(() => {
      state.streamRaf = null;
      const nearBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 90;
      syncStreamingBubble();
      if (nearBottom) els.messages.scrollTop = els.messages.scrollHeight;
    });
  }

  function renderMessages() {
    hidePopovers();
    const node = activeNode();
    els.messages.innerHTML = '';
    if (!node) return;
    const childrenByMsg = new Map();
    for (const cid of node.childrenIds) {
      const child = state.tree.nodes[cid];
      const mid = child?.anchor?.messageId;
      if (!mid) continue;
      if (!childrenByMsg.has(mid)) childrenByMsg.set(mid, []);
      childrenByMsg.get(mid).push(child);
    }

    if (!node.messages.length && !state.runs.has(runKey(state.tree.id, node.id))) {
      const empty = document.createElement('div');
      empty.className = 'messages-empty';
      empty.textContent = node.parentId
        ? 'Ask your side question below to explore this branch.'
        : `Ask a question about ${state.tree.workspaceDir} to start.`;
      els.messages.append(empty);
    }

    for (const msg of node.messages) {
      const wrap = document.createElement('article');
      wrap.className = `msg msg-${msg.role}${msg.error ? ' is-error' : ''}`;

      if (msg.role === 'assistant' && msg.tools?.length) {
        wrap.append(syncToolsDetails(msg.tools));
      }

      const body = document.createElement('div');
      body.className = 'msg-body';
      body.dataset.messageId = msg.id;
      if (msg.role === 'assistant') body.innerHTML = renderMarkdown(msg.content);
      else body.textContent = msg.content;

      const linked = childrenByMsg.get(msg.id) ?? [];
      applyAnchors(body, linked);
      if (msg.role === 'assistant') {
        for (const pre of body.querySelectorAll('pre')) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'code-copy-btn';
          // Label renders via CSS ::after so body.textContent and highlight offsets remain unchanged.
          btn.dataset.label = 'Copy';
          btn.setAttribute('aria-label', 'Copy code');
          pre.append(btn);
        }
      }
      wrap.append(body);

      if (linked.length) {
        const strip = document.createElement('div');
        strip.className = 'msg-branches';
        for (const child of linked) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'branch-chip';
          chip.title = child.anchor?.exact ? `"${child.anchor.exact}"` : child.summary;
          const dot = document.createElement('i');
          dot.className = `dot ${child.status === 'understood' ? 'dot-understood' : 'dot-open'}`;
          const label = document.createElement('span');
          label.textContent = `↳ ${child.summary}`;
          chip.append(dot, label);
          chip.addEventListener('click', () => selectNode(child.id));
          strip.append(chip);
        }
        wrap.append(strip);
      }

      els.messages.append(wrap);
    }

    syncStreamingBubble();
    renderComposerState();

    if (state.pulseNodeId) {
      const target = els.messages.querySelector('.branch-anchor.is-pulsing');
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => {
        for (const el of els.messages.querySelectorAll('.branch-anchor.is-pulsing')) el.classList.remove('is-pulsing');
        state.pulseNodeId = null;
      }, 1800);
    } else {
      els.messages.scrollTop = els.messages.scrollHeight;
    }
  }

  function renderAll(shouldFit = false) {
    renderTopbar();
    const hasTree = Boolean(state.tree);
    els.emptyState.hidden = hasTree;
    els.nodeView.hidden = !hasTree;
    syncPaneVisibility(shouldFit);
    renderTree(shouldFit);
    if (hasTree) {
      renderHeader();
      renderMessages();
    }
  }

  function selectNode(nodeId, pulseChildId = null) {
    if (!state.tree?.nodes[nodeId]) return;
    state.activeNodeId = nodeId;
    state.pulseNodeId = pulseChildId;
    // Expand collapsed ancestors so the active node stays visible in the outline.
    for (const anc of getAncestorIds(state.tree, nodeId)) {
      if (anc !== nodeId) state.collapsed.delete(anc);
    }
    renderTree(false);
    panIntoView(nodeId);
    renderHeader();
    renderMessages();
  }

  async function loadTree(treeId, preserveNode = false) {
    const prevNodeId = preserveNode && state.tree?.id === treeId ? state.activeNodeId : null;
    const { tree } = await api.getTree(treeId);
    state.tree = tree;
    state.activeNodeId = prevNodeId && tree.nodes[prevNodeId] ? prevNodeId : tree.rootId;
    state.collapsed.clear();
    if (!preserveNode) {
      state.filterQuery = '';
      els.treeSearch.value = '';
    }
    loadSkills(tree.workspaceDir);
    renderAll(!preserveNode);
  }

  function loadSkills(workspaceDir = '') {
    const dir = workspaceDir || '';
    if (state.skillsWorkspace === dir) return;
    state.skillsWorkspace = dir;
    api.listSkills?.(dir).then(({ skills }) => {
      if (state.skillsWorkspace === dir) state.skills = skills || [];
    }).catch(() => {});
  }

  function syncEffortDropdown() {
    const group = state.modelGroups.find((g) => g.base === state.selectedBase);
    const efforts = group?.efforts ?? [];
    els.effortSelect.innerHTML = '';
    if (!efforts.length) {
      els.effortSelect.hidden = true;
      state.selectedModel = resolveGroupedModel(state.modelGroups, state.selectedBase, '');
      return;
    }
    state.selectedEffort = pickDefaultEffort(efforts, state.selectedEffort);
    for (const e of efforts) {
      const opt = document.createElement('option');
      opt.value = e.effort;
      opt.textContent = e.effort;
      if (e.effort === state.selectedEffort) opt.selected = true;
      els.effortSelect.append(opt);
    }
    els.effortSelect.hidden = false;
    state.selectedModel = resolveGroupedModel(state.modelGroups, state.selectedBase, state.selectedEffort);
  }

  function hideSkillMenu() {
    els.skillMenu.hidden = true;
    state.skillMatches = [];
    state.skillIndex = 0;
  }

  function renderSkillMenu() {
    const val = els.composerInput.value;
    const pos = els.composerInput.selectionStart ?? val.length;
    const before = val.slice(0, pos);
    const m = before.match(/^\/([a-z0-9_-]*)$/i);
    if (!m || !state.skills.length) {
      hideSkillMenu();
      return;
    }
    const q = m[1].toLowerCase();
    const matches = state.skills
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
      .sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        return aStarts - bStarts || a.name.localeCompare(b.name);
      })
      .slice(0, 12);
    if (!matches.length) {
      hideSkillMenu();
      return;
    }
    state.skillMatches = matches;
    state.skillIndex = Math.min(state.skillIndex, matches.length - 1);
    els.skillMenu.innerHTML = '';
    matches.forEach((s, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skill-item${idx === state.skillIndex ? ' is-selected' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === state.skillIndex));
      const name = document.createElement('span');
      name.className = 'skill-item-name';
      name.textContent = `/${s.name}`;
      const desc = document.createElement('span');
      desc.className = 'skill-item-desc';
      desc.textContent = s.description;
      btn.append(name, desc);
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applySkill(s.name);
      });
      els.skillMenu.append(btn);
    });
    els.skillMenu.hidden = false;
  }

  function applySkill(name) {
    const val = els.composerInput.value;
    const pos = els.composerInput.selectionStart ?? val.length;
    const rest = val.slice(pos).replace(/^\s*/, '');
    const prefix = `/${name} `;
    els.composerInput.value = prefix + rest;
    els.composerInput.focus();
    els.composerInput.setSelectionRange(prefix.length, prefix.length);
    hideSkillMenu();
  }

  async function refreshTreeList() {
    const { trees } = await api.listTrees();
    state.trees = trees;
    renderTopbar();
  }

  function boundaryOffset(root, container, offset) {
    const r = document.createRange();
    r.setStart(root, 0);
    r.setEnd(container, offset);
    return r.cloneContents().textContent.length;
  }

  function captureSelectionAnchor() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const startBody = range.startContainer.nodeType === 1
      ? range.startContainer.closest('.msg-body[data-message-id]')
      : range.startContainer.parentElement?.closest('.msg-body[data-message-id]');
    const endBody = range.endContainer.nodeType === 1
      ? range.endContainer.closest('.msg-body[data-message-id]')
      : range.endContainer.parentElement?.closest('.msg-body[data-message-id]');
    if (!startBody || startBody !== endBody) return null;

    const fullText = startBody.textContent || '';
    const startRaw = boundaryOffset(startBody, range.startContainer, range.startOffset);
    const endRaw = boundaryOffset(startBody, range.endContainer, range.endOffset);
    if (startRaw < 0 || endRaw <= startRaw) return null;

    let start = startRaw;
    let end = endRaw;
    while (start < end && /\s/.test(fullText[start])) start++;
    while (end > start && /\s/.test(fullText[end - 1])) end--;
    if (end <= start) return null;

    return {
      anchor: {
        messageId: startBody.dataset.messageId,
        exact: fullText.slice(start, end),
        prefix: fullText.slice(Math.max(0, start - 48), start),
        suffix: fullText.slice(end, end + 48),
        start,
        end,
      },
      rect: range.getBoundingClientRect(),
    };
  }

  function placePopover(el, anchorRect) {
    el.hidden = false;
    const { width, height } = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchorRect.left + anchorRect.width / 2 - width / 2));
    const topAbove = anchorRect.top - height - 8;
    const top = topAbove > 8 ? topAbove : Math.min(window.innerHeight - height - 8, anchorRect.bottom + 8);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function hidePopovers() {
    els.popover.hidden = true;
    els.popoverForm.hidden = true;
    els.popoverTrigger.hidden = false;
    els.popoverInput.value = '';
    els.overlapPopover.hidden = true;
    state.pendingAnchor = null;
  }

  function showOverlapPicker(nodeIds, rect) {
    els.overlapPopover.innerHTML = '';
    for (const nid of nodeIds) {
      const n = state.tree?.nodes[nid];
      if (!n) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'overlap-item';
      const dot = document.createElement('i');
      dot.className = `dot ${n.status === 'understood' ? 'dot-understood' : 'dot-open'}`;
      const txt = document.createElement('span');
      txt.textContent = n.summary;
      btn.append(dot, txt);
      btn.addEventListener('click', () => {
        hidePopovers();
        selectNode(nid);
      });
      els.overlapPopover.append(btn);
    }
    placePopover(els.overlapPopover, rect);
  }

  async function createAndEnterBranch({ anchor, question }) {
    if (!state.tree || !state.activeNodeId) return;
    const parentId = state.activeNodeId;
    const { node } = await api.createBranch(state.tree.id, {
      parentId,
      anchor,
      question,
      model: state.selectedModel,
      send: Boolean(question),
    });
    state.tree.nodes[node.id] = node;
    const parent = state.tree.nodes[parentId];
    if (parent && !parent.childrenIds.includes(node.id)) parent.childrenIds.push(node.id);
    if (question && !state.runs.has(runKey(state.tree.id, node.id))) {
      state.runs.set(runKey(state.tree.id, node.id), { text: '', tools: [] });
    }
    const meta = state.trees.find((t) => t.id === state.tree.id);
    if (meta) meta.nodeCount = Object.keys(state.tree.nodes).length;
    renderTopbar();
    selectNode(node.id);
    if (!question) els.composerInput.focus();
  }

  function handleEvent(event, data) {
    if (event === 'snapshot') {
      state.runs.clear();
      for (const r of data.runs || []) state.runs.set(runKey(r.treeId, r.nodeId), { text: r.text, tools: [...r.tools] });
      renderTree(false);
      syncStreamingBubble();
      renderComposerState();
      return;
    }
    if (event === 'resync') {
      if (state.tree) loadTree(state.tree.id, true).catch(() => {});
      return;
    }
    if (event === 'node:start') {
      const { treeId, nodeId, userMessage, summary, treeTitle } = data;
      state.runs.set(runKey(treeId, nodeId), { text: '', tools: [] });
      if (state.tree?.id === treeId && state.tree.nodes[nodeId]) {
        const node = state.tree.nodes[nodeId];
        upsertMessage(node, userMessage);
        if (summary) node.summary = summary;
        if (treeTitle) {
          state.tree.title = treeTitle;
          const meta = state.trees.find((t) => t.id === treeId);
          if (meta) meta.title = treeTitle;
          renderTopbar();
        }
        renderTree(false);
        if (state.activeNodeId === nodeId) {
          renderHeader();
          renderMessages();
        }
      }
      return;
    }
    if (event === 'node:tool') {
      const run = state.runs.get(runKey(data.treeId, data.nodeId));
      if (!run) return;
      run.tools.push(data.label);
      if (state.tree?.id === data.treeId && state.activeNodeId === data.nodeId) scheduleStreamRender();
      return;
    }
    if (event === 'node:delta') {
      const run = state.runs.get(runKey(data.treeId, data.nodeId));
      if (!run) return;
      run.text += data.delta;
      if (state.tree?.id === data.treeId && state.activeNodeId === data.nodeId) scheduleStreamRender();
      return;
    }
    if (event === 'node:done') {
      state.runs.delete(runKey(data.treeId, data.nodeId));
      if (state.tree?.id === data.treeId && state.tree.nodes[data.nodeId]) {
        upsertMessage(state.tree.nodes[data.nodeId], data.message);
        renderTree(false);
        if (state.activeNodeId === data.nodeId) renderMessages();
      }
      return;
    }
    if (event === 'node:summary') {
      const { treeId, nodeId, summary, treeTitle } = data;
      if (state.tree?.id === treeId && state.tree.nodes[nodeId]) {
        state.tree.nodes[nodeId].summary = summary;
        if (treeTitle) state.tree.title = treeTitle;
        const meta = state.trees.find((t) => t.id === treeId);
        if (meta && treeTitle) meta.title = treeTitle;
        renderTopbar();
        renderTree(false);
        if (state.activeNodeId === nodeId || getAncestorIds(state.tree, state.activeNodeId).has(nodeId)) renderHeader();
        if (state.activeNodeId === state.tree.nodes[nodeId].parentId) renderMessages();
      }
    }
  }

  // --- Controls ---
  els.toggleTreeBtn.addEventListener('click', () => {
    if (isNarrow()) {
      if (state.drawerOpen && state.treeMode === 'list') state.drawerOpen = false;
      else { state.treeMode = 'list'; state.drawerOpen = true; }
      syncPaneVisibility(false);
    } else {
      if (!state.sidebarCollapsed && state.treeMode === 'list') state.sidebarCollapsed = true;
      else { state.sidebarCollapsed = false; setTreeMode('list', false); }
      syncPaneVisibility(false);
    }
  });

  els.topbarMapBtn.addEventListener('click', () => {
    if (isNarrow()) {
      if (state.drawerOpen && state.treeMode === 'map') state.drawerOpen = false;
      else { state.treeMode = 'map'; state.drawerOpen = true; }
      syncPaneVisibility(true);
      if (state.drawerOpen) renderMap(true);
    } else {
      if (!state.sidebarCollapsed && state.treeMode === 'map') {
        state.sidebarCollapsed = true;
        syncPaneVisibility(false);
      } else {
        state.sidebarCollapsed = false;
        setTreeMode('map', true);
      }
    }
  });

  els.closeTreeBtn.addEventListener('click', closeDrawerIfNarrow);
  els.backdrop.addEventListener('click', closeDrawerIfNarrow);
  els.modeListBtn.addEventListener('click', () => setTreeMode('list', false));
  els.modeMapBtn.addEventListener('click', () => setTreeMode('map', true));
  window.addEventListener('resize', () => syncPaneVisibility(false));

  els.treeSearch.addEventListener('input', () => {
    state.filterQuery = els.treeSearch.value;
    renderTree(false);
  });
  els.openOnlyBtn.addEventListener('click', () => {
    state.openOnly = !state.openOnly;
    els.openOnlyBtn.classList.toggle('is-active', state.openOnly);
    renderTree(false);
  });
  els.exportMdBtn.addEventListener('click', () => {
    if (!state.tree) return;
    const md = exportTreeMarkdown(state.tree);
    const n = Object.keys(state.tree.nodes).length;
    copyText(md).then(() => showToast(`Copied Markdown (${n} node${n === 1 ? '' : 's'})`));
  });
  els.modelSelect.addEventListener('change', () => {
    state.selectedBase = els.modelSelect.value;
    syncEffortDropdown();
  });
  els.effortSelect.addEventListener('change', () => {
    state.selectedEffort = els.effortSelect.value;
    state.selectedModel = resolveGroupedModel(state.modelGroups, state.selectedBase, state.selectedEffort);
  });

  els.treeSelect.addEventListener('change', () => {
    if (els.treeSelect.value) loadTree(els.treeSelect.value).catch((e) => showToast(e.message));
  });

  function openNewTreeDialog() {
    els.dialogDir.value = state.tree?.workspaceDir || state.homeDir || '';
    els.dialogTitle.value = '';
    els.dialogError.hidden = true;
    els.dialog.showModal();
    els.dialogDir.focus();
    els.dialogDir.select();
  }
  els.newTreeBtn.addEventListener('click', openNewTreeDialog);
  els.emptyNewBtn.addEventListener('click', openNewTreeDialog);
  els.dialogCancel.addEventListener('click', () => els.dialog.close());

  els.dialogForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.dialogError.hidden = true;
    try {
      const { tree } = await api.createTree({ workspaceDir: els.dialogDir.value, title: els.dialogTitle.value });
      els.dialog.close();
      await refreshTreeList();
      state.tree = tree;
      state.activeNodeId = tree.rootId;
      state.collapsed.clear();
      loadSkills(tree.workspaceDir);
      renderAll(true);
      els.composerInput.focus();
    } catch (err) {
      els.dialogError.textContent = err.message;
      els.dialogError.hidden = false;
    }
  });

  withInlineConfirm(els.deleteTreeBtn, 'Delete', async () => {
    if (!state.tree) return;
    try {
      await api.deleteTree(state.tree.id);
      await refreshTreeList();
      if (state.trees.length) await loadTree(state.trees[0].id);
      else { state.tree = null; state.activeNodeId = null; renderAll(false); }
    } catch (err) { showToast(err.message); }
  });

  const resetDeleteNode = withInlineConfirm(els.deleteNodeBtn, 'Delete', async () => {
    const node = activeNode();
    if (!node?.parentId) return;
    const parentId = node.parentId;
    try {
      const { removed } = await api.deleteNode(state.tree.id, node.id);
      for (const nid of removed) {
        delete state.tree.nodes[nid];
        state.runs.delete(runKey(state.tree.id, nid));
      }
      const parent = state.tree.nodes[parentId];
      if (parent) parent.childrenIds = parent.childrenIds.filter((cid) => cid !== node.id);
      const meta = state.trees.find((t) => t.id === state.tree.id);
      if (meta) meta.nodeCount = Object.keys(state.tree.nodes).length;
      renderTopbar();
      selectNode(parentId);
    } catch (err) { showToast(err.message); }
  });

  els.summaryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); els.summaryInput.blur(); }
    if (e.key === 'Escape') { els.summaryInput.value = activeNode()?.summary ?? ''; els.summaryInput.blur(); }
  });
  els.summaryInput.addEventListener('blur', async () => {
    const node = activeNode();
    const next = els.summaryInput.value.trim();
    if (!node || !next || next === node.summary) { els.summaryInput.value = node?.summary ?? ''; return; }
    try {
      const { node: updated, treeTitle } = await api.updateNode(state.tree.id, node.id, { summary: next });
      node.summary = updated.summary;
      if (treeTitle) {
        state.tree.title = treeTitle;
        const meta = state.trees.find((t) => t.id === state.tree.id);
        if (meta) meta.title = treeTitle;
        renderTopbar();
      }
      renderTree(false);
      renderHeader();
    } catch (err) { showToast(err.message); }
  });

  els.toggleStatusBtn.addEventListener('click', async () => {
    const node = activeNode();
    if (!node) return;
    const status = node.status === 'understood' ? 'open' : 'understood';
    try {
      await api.updateNode(state.tree.id, node.id, { status });
      node.status = status;
      renderTree(false);
      renderHeader();
    } catch (err) { showToast(err.message); }
  });

  els.addBranchBtn.addEventListener('click', () => {
    createAndEnterBranch({ anchor: null, question: '' }).catch((e) => showToast(e.message));
  });

  els.anchorCallout.addEventListener('click', () => {
    const node = activeNode();
    if (node?.parentId && node.anchor?.exact) selectNode(node.parentId, node.id);
  });

  els.composerInput.addEventListener('input', renderSkillMenu);
  els.composerInput.addEventListener('blur', () => setTimeout(hideSkillMenu, 120));
  els.composerInput.addEventListener('keydown', (e) => {
    if (!els.skillMenu.hidden && state.skillMatches.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.skillIndex = (state.skillIndex + 1) % state.skillMatches.length;
        renderSkillMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.skillIndex = (state.skillIndex - 1 + state.skillMatches.length) % state.skillMatches.length;
        renderSkillMenu();
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        applySkill(state.skillMatches[state.skillIndex].name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSkillMenu();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.composer.requestSubmit();
    }
  });
  els.composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const node = activeNode();
    const content = els.composerInput.value.trim();
    if (!node || !content) return;
    els.composerInput.value = '';
    try {
      const { userMessage } = await api.sendMessage(state.tree.id, node.id, content, state.selectedModel);
      upsertMessage(node, userMessage);
      if (!state.runs.has(runKey(state.tree.id, node.id))) state.runs.set(runKey(state.tree.id, node.id), { text: '', tools: [] });
      renderTree(false);
      renderMessages();
    } catch (err) {
      els.composerInput.value = content;
      showToast(err.message);
    }
  });
  els.stopBtn.addEventListener('click', () => {
    if (state.tree && state.activeNodeId) api.abortMessage(state.tree.id, state.activeNodeId).catch((e) => showToast(e.message));
  });

  els.messages.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.code-copy-btn');
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();
      const pre = copyBtn.closest('pre');
      const code = pre?.querySelector('code')?.textContent ?? pre?.textContent ?? '';
      copyText(code).then(() => {
        copyBtn.dataset.label = 'Copied';
        clearTimeout(copyBtn._t);
        copyBtn._t = setTimeout(() => { copyBtn.dataset.label = 'Copy'; }, 1400);
      });
      return;
    }
    const anchorEl = e.target.closest('.branch-anchor');
    if (anchorEl && window.getSelection()?.isCollapsed) {
      e.preventDefault();
      e.stopPropagation();
      const ids = anchorEl.dataset.nodeIds.split(',').filter(Boolean);
      if (ids.length === 1) selectNode(ids[0]);
      else if (ids.length > 1) showOverlapPicker(ids, anchorEl.getBoundingClientRect());
      return;
    }
    const fileBtn = e.target.closest('.file-link');
    if (fileBtn) copyText(fileBtn.dataset.path).then(() => showToast(`Copied: ${fileBtn.dataset.path}`));
  });

  els.messages.addEventListener('mouseup', (e) => {
    if (e.target.closest('.code-copy-btn')) return;
    setTimeout(() => {
      const hit = captureSelectionAnchor();
      if (!hit) return;
      els.overlapPopover.hidden = true;
      state.pendingAnchor = hit.anchor;
      els.popoverTrigger.hidden = false;
      els.popoverForm.hidden = true;
      placePopover(els.popover, hit.rect);
      els.popover._rect = hit.rect;
    }, 0);
  });

  els.popoverTrigger.addEventListener('click', () => {
    if (!state.pendingAnchor) return;
    els.popoverQuote.textContent = `"${state.pendingAnchor.exact}"`;
    els.popoverTrigger.hidden = true;
    els.popoverForm.hidden = false;
    placePopover(els.popover, els.popover._rect || els.popover.getBoundingClientRect());
    els.popoverInput.focus();
  });
  els.popoverCancel.addEventListener('click', hidePopovers);
  els.popoverInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); hidePopovers(); }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); els.popoverForm.requestSubmit(); }
  });
  els.popoverForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const anchor = state.pendingAnchor;
    const question = els.popoverInput.value.trim();
    if (!anchor || !question) return;
    hidePopovers();
    window.getSelection()?.removeAllRanges();
    try { await createAndEnterBranch({ anchor, question }); }
    catch (err) { showToast(err.message); }
  });

  document.addEventListener('mousedown', (e) => {
    if (!els.popover.hidden && !els.popover.contains(e.target)) hidePopovers();
    if (!els.overlapPopover.hidden && !els.overlapPopover.contains(e.target)) els.overlapPopover.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && (!els.popover.hidden || !els.overlapPopover.hidden)) hidePopovers();
    else if (e.key === 'Escape' && isNarrow() && state.drawerOpen) closeDrawerIfNarrow();
  });

  // Pan & zoom on the map SVG.
  function zoomBy(factor, cx, cy) {
    const next = Math.max(0.25, Math.min(2.2, state.view.scale * factor));
    const ratio = next / state.view.scale;
    state.view.x = cx - (cx - state.view.x) * ratio;
    state.view.y = cy - (cy - state.view.y) * ratio;
    state.view.scale = next;
    applyViewport();
  }
  els.treeCanvasWrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = els.treeCanvasWrap.getBoundingClientRect();
    zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });

  let pan = null;
  els.treeCanvasWrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.node-card')) return;
    pan = { x: e.clientX, y: e.clientY, vx: state.view.x, vy: state.view.y };
    els.treeCanvasWrap.classList.add('panning');
    els.treeCanvasWrap.setPointerCapture(e.pointerId);
  });
  els.treeCanvasWrap.addEventListener('pointermove', (e) => {
    if (!pan) return;
    state.view.x = pan.vx + (e.clientX - pan.x);
    state.view.y = pan.vy + (e.clientY - pan.y);
    applyViewport();
  });
  const endPan = () => {
    if (!pan) return;
    els.treeCanvasWrap.classList.remove('panning');
    pan = null;
  };
  els.treeCanvasWrap.addEventListener('pointerup', endPan);
  els.treeCanvasWrap.addEventListener('pointercancel', endPan);

  els.zoomIn.addEventListener('click', () => {
    const r = els.treeCanvasWrap.getBoundingClientRect();
    zoomBy(1.2, r.width / 2, r.height / 2);
  });
  els.zoomOut.addEventListener('click', () => {
    const r = els.treeCanvasWrap.getBoundingClientRect();
    zoomBy(1 / 1.2, r.width / 2, r.height / 2);
  });
  els.zoomFit.addEventListener('click', fitTree);

  els.splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    els.splitter.classList.add('dragging');
    const startX = e.clientX;
    const startW = els.treePane.getBoundingClientRect().width;
    const onMove = (ev) => {
      const w = Math.max(190, Math.min(window.innerWidth * 0.72, startW + (ev.clientX - startX)));
      els.treePane.style.width = `${w}px`;
    };
    const onUp = () => {
      els.splitter.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  async function openTarget({ treeId, nodeId, started }) {
    if (!treeId) return;
    try {
      await refreshTreeList();
      await loadTree(treeId, false);
      const targetId = nodeId && state.tree?.nodes?.[nodeId] ? nodeId : state.tree?.rootId;
      if (targetId && started) {
        const node = state.tree.nodes[targetId];
        const last = node.messages[node.messages.length - 1];
        if (last?.role === 'user' && !state.runs.has(runKey(treeId, targetId))) {
          state.runs.set(runKey(treeId, targetId), { text: '', tools: [] });
        }
      }
      if (targetId) selectNode(targetId);
      closeDrawerIfNarrow();
    } catch (err) {
      showToast(err.message);
    }
  }

  let booted = false;
  let queuedTarget = null;
  api.onNavigate?.((target) => {
    if (booted) openTarget(target);
    else queuedTarget = target;
  });

  (async () => {
    try {
      const health = await api.health();
      state.homeDir = health.homeDir || '';
      if (!health.agyBin) {
        els.agyStatus.textContent = 'agy missing';
        els.agyStatus.hidden = false;
      }
      api.subscribe(handleEvent);
      loadSkills('');
      api.listModels?.().then(({ models, defaultModel }) => {
        const groups = groupModels(models);
        if (!groups.length) return;
        state.modelGroups = groups;
        els.modelSelect.innerHTML = '';
        const def = document.createElement('option');
        def.value = '';
        def.textContent = defaultModel ? `Default (${defaultModel})` : 'Model: default';
        els.modelSelect.append(def);
        for (const g of groups) {
          const opt = document.createElement('option');
          opt.value = g.base;
          opt.textContent = g.base;
          els.modelSelect.append(opt);
        }
        els.modelSelect.hidden = false;
        syncEffortDropdown();
      }).catch(() => {});
      await refreshTreeList();
      booted = true;
      if (queuedTarget) {
        const t = queuedTarget;
        queuedTarget = null;
        await openTarget(t);
      } else if (state.trees.length) {
        await loadTree(state.trees[0].id);
      } else {
        renderAll(false);
      }
    } catch (err) {
      showToast(`Failed to connect: ${err.message}`);
    }
  })();
}
