# TreeChat

Explore codebases and documentation as an arbitrarily deep **branching conversation tree** inside Antigravity's side panel.

## Features

- **Highlight to branch (infinite depth):** select any term or paragraph in a reply, click **Ask side question**, and ask a nested follow-up—children, grandchildren, and beyond.
- **Inline hyperlinks back into branches:** returning to a parent wraps every branched span as a clickable link (amber while open, green once marked **Done**) with overlap support and a **Jump back** bar.
- **Compact Tree outline + zoomable Map:** switch between a slim collapsible sidebar outline (with search, an **Open** unresolved filter, and open-descendant badges) and a zoomable/pannable SVG map.
- **Reads your local repo:** each tree targets a local folder and runs your signed-in `agy` CLI in read-only mode, with foldable tool steps, hover `Copy` on code blocks, `/` skill autocomplete, a 2-fold model + thinking effort selector, and one-click **Export** to Markdown.
- **Jump from the main chat:** highlight text -> click **Quote** -> type `/treechat <question>` to open the side panel straight onto a new tree with your quote.

## Prerequisites

- **Antigravity App** (`v2.34.0+`) for the interactive MCP App side panel.
- **`agy` CLI** installed and signed in (`AGY_BIN`, `~/.gemini/bin/agy`, or `PATH`).

## Install

```bash
agy plugin install https://github.com/wzy-782/treechat
```

Then open **TreeChat** from the Antigravity App side panel's **`+`** menu, **Overview > Plugins**, or by typing `/treechat` in chat.

## Standalone local web app (optional)

For browsers or VS Code's Simple Browser (without Antigravity's MCP App host):

```bash
npm install
npm start
# Open http://127.0.0.1:4317
```

## Development

```bash
npm install
npm run build                  # Rebuilds dist/app.html and dist/mcp-server.cjs
npm test                       # Runs unit & MCP stdio tests
agy plugin validate --strict . # Validates plugin manifest and components
```
