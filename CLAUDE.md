# Project rules

Ponytail (global plugin) stays active. Do not modify application logic or n8n workflows unless asked.

## graphify (code graph)

Local, code-only AST graph at `graphify-out/graph.json` (git-ignored, no LLM/API calls).

- Before reading more than one source file, query the graph first; then read only the files/lines it points to.
- Never load `graphify-out/graph.json` or the whole graph into context. Use targeted commands only:
  - `graphify query "<question>" --budget 1500` — relevant nodes with file:line
  - `graphify explain "<symbol>"` — one node and its neighbours
  - `graphify path "<A>" "<B>"` — how two symbols connect
- Graph refreshes automatically via git hooks (commit/checkout/merge). After uncommitted edits run `graphify update .`.
- Rebuild from scratch: `graphify extract . --code-only`. Exclusions live in `.graphifyignore` (+ `.gitignore`).
