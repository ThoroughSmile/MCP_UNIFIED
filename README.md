# Unified Local AI MCP

One local MCP server that combines the existing Workspace and Memory capabilities. It exposes the same five model-facing tools:

| Tool | Purpose |
|---|---|
| `read` | List folders and read selected line ranges from text files. |
| `search` | Search file names and text contents within the allowed workspace. |
| `edit` | Create, overwrite, replace, move, rename, and delete files when Operator Mode is enabled. |
| `recall` | Retrieve relevant entries from the user-selected memory profile. |
| `remember` | Create or update durable entries in the user-selected memory profile. |

The Workspace and Memory systems remain separate modules inside one MCP process. The Memory browser dashboard is retained as a separate local service.

## Requirements

- Windows 10/11
- Node.js 22.16 or newer
- LM Studio (for model tool access)

Node 22.16 is the minimum because the Memory store uses Node's built-in `node:sqlite` module. The MCP SDK and Zod are installed through npm.

## First setup

1. Extract this repository to a stable local folder, for example `D:\AI\MCPs\Unified-Local-AI-MCP`.
2. Open a terminal in that folder.
3. Run:

   ```powershell
   npm ci
   ```

4. Review `data\workspace-settings.json`. A starter file is included in the ZIP for this machine; it is ignored by Git. If it needs to point to another folder, open `tools\Open-Workspace-Control.cmd` and choose the folder there.
5. The first start creates three empty Memory profiles under `data\memory\MemoryFiles` and selects `Qwen 4B Personal` by default.

## Connect to LM Studio

Add this server entry to LM Studio's MCP configuration. Replace the example folder with the actual folder where you extracted the repository:

```json
{
  "mcpServers": {
    "unified-local-ai": {
      "command": "node",
      "args": ["D:\\AI\\MCPs\\Unified-Local-AI-MCP\\server.mjs"],
      "env": {
        "UNIFIED_MCP_DATA_DIR": "D:\\AI\\MCPs\\Unified-Local-AI-MCP\\data",
        "WORKSPACE_ROOT": "D:\\AI\\model_playground"
      }
    }
  }
}
```

If `mcp.json` already contains other servers, add only the `unified-local-ai` entry inside its existing `mcpServers` object; do not replace the whole file. Restart or refresh the MCP connection in LM Studio. The server writes diagnostic messages to stderr; stdout is reserved for MCP communication.

## Memory Dashboard

Run `tools\Start-Memory-Dashboard.cmd` or use:

```powershell
npm run dashboard
```

The dashboard opens at `http://127.0.0.1:8765`. It retains the existing profile workflow: inspect entries, choose the active profile for the model, create/edit/delete memories, and copy selected entries between profiles. The MCP's `recall` and `remember` tools always use the active profile selected in the dashboard.

## Workspace settings

Open `tools\Open-Workspace-Control.cmd` to configure:

- **Access scope:** Restricted to one folder, or unrestricted.
- **Permission mode:** Safe (read/search only) or Operator (enables `edit`).
- **Maximum lines per read:** 100–2,000; initial local setting is 500.

The read character cap is stored as `maxReadChars` in `data\workspace-settings.json` (initial value: 32,000). Supported range: 4,000–120,000. The server reloads settings while running.

## Efficiency changes

### Workspace

- File reads build a byte-offset line index once per unchanged file. Later ranges can jump directly to their starting byte rather than scanning from line 1 every time.
- Cached indexes are invalidated after edits and when file metadata changes. The cache is bounded by file count and total indexed lines.
- Very large files that exceed the in-memory index threshold fall back to streaming reads rather than attempting to keep a huge index in memory.
- Search streams eligible text files line by line rather than loading each file and splitting the entire contents into an array.
- Search retains the previous generated-folder and binary-file exclusions.
- Reads report the actual file length and next line. Requests beyond EOF get a concrete boundary message.
- Repeated identical reads/searches are detected within a short time window; after two identical responses, further repeats return a small loop-protection error instead of duplicating the full content.

### Memory

- Memory databases use SQLite WAL mode and a busy timeout so the dashboard and MCP can access profiles more reliably at the same time.
- An FTS5 full-text index and SQLite triggers keep the search index in sync with memory creates, updates, deletes, and copies.
- `recall` asks SQLite for the most relevant matches and returns only the requested number of entries, rather than loading every memory into JavaScript and ranking the entire collection on every request.
- If FTS5 is unavailable in a particular SQLite build, recall falls back to the original in-process matching behavior.

## Runtime data and GitHub

All machine-specific settings and databases live under `data/`:

- `data/workspace-settings.json`
- `data/memory/MemoryFiles/*.sqlite`
- `data/memory/memory-settings.json`

The `.gitignore` excludes runtime data, SQLite databases, installed dependencies, logs and secrets. Keep user data out of the GitHub repository. `config-examples/` contains safe example settings without machine-specific paths.

## Tests

Run:

```powershell
npm test
```

The included tests cover line indexing, UTF-8/CRLF reads, end-of-file handling, cache invalidation, bounded reads, repeated-request detection, SQLite memory creation/update/copy/search, and the Memory Dashboard's protected API routes.

The MCP SDK handshake with LM Studio and Windows-specific PowerShell controls still need testing on the target Windows installation.
