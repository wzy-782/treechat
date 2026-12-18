---
name: treechat
description: >-
  Open the TreeChat side panel and optionally send a quoted excerpt and question
  there to start a branching reading thread without cluttering the main chat.
  Use when the user invokes /treechat or asks to open or ask a quote in TreeChat.
---

# Ask in TreeChat

Forward the user's request straight to the `treechat_treechat` MCP server's
`open_treechat` tool so the answer streams inside the TreeChat side panel
instead of this main conversation.

1. Read the schema for `open_treechat` under the `treechat_treechat` MCP server
   if it is not already loaded, then call `open_treechat` with:
   - `quote`: verbatim text of any `@[Quote]` or quoted block the user attached
     (omit if none).
   - `question`: the user's question text after `/treechat` (omit if none; when
     `quote` is set without `question`, TreeChat explains the quote).
   - `workspaceDir`: the user's active workspace path if one is open; otherwise
     the local repo/folder path clearly being discussed, or omit to reuse the
     most recent TreeChat workspace.
   - `treeId` / `parentNodeId`: pass only if the user explicitly names an
     existing tree/node to branch under; otherwise leave omitted so it starts a
     fresh tree.
   - If the user wrote bare `/treechat` with no quote and no question, call
     `open_treechat` with `{}`.
2. If `open_treechat` asks for `workspaceDir` (no trees exist yet and no active
   workspace is set), ask the user which local folder path to use.
3. Do **not** write a duplicate explanation in the main chat. Reply in one short
   sentence confirming TreeChat opened in the side panel (and noting whether it
   started answering).
