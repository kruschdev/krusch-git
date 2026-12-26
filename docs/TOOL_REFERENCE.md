# Krusch-Git MCP Tool Reference (v1.2.4)

> Authoritative specification for all Model Context Protocol (MCP) tools provided by `krusch-git`.

The server exposes **7 canonical tools** over `StdioServerTransport` (`server/mcp.js`). Legacy `pg_git_*` tool calls are automatically aliased for backward compatibility. All tools return MCP text content blocks (`{ content: [{ type: "text", text }] }`).

---

## 1. `krusch_git_list_repos`

List all available Git repositories indexed in PostgreSQL.

* **Alias**: `pg_git_list_repos`
* **Input Schema**: `{ "type": "object", "properties": {} }`
* **Output**: Formatted newline-delimited list (`ID: <id> | Name: <name> | Desc: <desc>`).

---

## 2. `krusch_git_read_tree`

Read the directory structure (DAG node) of a specific repository. If `tree_sha`/`tree_id` is omitted or `'HEAD'`, reads the root tree of the `main` branch.

* **Alias**: `pg_git_read_tree`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "repo": { "type": "string", "description": "Repository name (e.g. 'krusch-git', 'krusch-context-mcp')." },
      "project": { "type": "string", "description": "Alias for repo." },
      "repository_id": { "type": "number", "description": "The ID of the repository." },
      "tree_sha": { "type": "string", "description": "Specific SHA-1 tree hash, or 'HEAD' for root tree." },
      "tree_id": { "type": "string", "description": "Legacy alias for tree_sha." }
    }
  }
  ```

---

## 3. `krusch_git_read_blob`

Read source file contents of a specific blob SHA-1 or relative `file_path` within a repository. Sensitive paths (`.env`, `.git`, `.credentials`, `.secrets`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`) and symlink escapes are blocked. When `blob_id` is combined with `repo`/`project`/`repository_id`, repository ownership is enforced.

* **Alias**: `pg_git_read_blob`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "repo": { "type": "string", "description": "Repository name (e.g. 'krusch-git', 'krusch-context-mcp')." },
      "project": { "type": "string", "description": "Alias for repo." },
      "repository_id": { "type": "number", "description": "Optional repository ID." },
      "file_path": { "type": "string", "description": "Relative file path within repository." },
      "blob_id": { "type": "string", "description": "The SHA-1 hash of the blob." }
    }
  }
  ```
* Requires either `blob_id` or `file_path`.

---

## 4. `krusch_git_semantic_search`

Search code files using Hybrid RRF (BM25 + `pgvector`), pure semantic vector, or keyword search. Results are decayed by age.

* **Alias**: `pg_git_semantic_search`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "The search query." },
      "repo": { "type": "string", "description": "Repository name to filter search." },
      "project": { "type": "string", "description": "Alias for repo." },
      "repository_id": { "type": "number", "description": "Optional repository ID." },
      "search_type": { "type": "string", "enum": ["hybrid", "semantic", "keyword"], "default": "hybrid" },
      "limit": { "type": "number", "default": 5 }
    },
    "required": ["query"]
  }
  ```

---

## 5. `krusch_git_search_symbols`

Search extracted AST code symbols (functions, classes, methods, routes, types, variables) and Markdown heading sections (`section`) across repositories.

* **Alias**: `pg_git_search_symbols`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "Function, class, markdown heading, or symbol name to search for." },
      "repo": { "type": "string", "description": "Repository name to filter search." },
      "project": { "type": "string", "description": "Alias for repo." },
      "symbol_type": { "type": "string", "enum": ["function", "class", "method", "route", "type", "variable", "section"] },
      "limit": { "type": "number", "default": 10 },
      "repository_id": { "type": "number", "description": "Optional repository ID." }
    },
    "required": ["query"]
  }
  ```

---

## 6. `krusch_git_file_symbols`

List all code symbols declared inside a specific file or blob SHA-1.

* **Alias**: `pg_git_file_symbols`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "repo": { "type": "string", "description": "Repository name." },
      "project": { "type": "string", "description": "Alias for repo." },
      "repository_id": { "type": "number", "description": "Optional repository ID." },
      "file_path": { "type": "string", "description": "Relative file path within repository." },
      "blob_id": { "type": "string", "description": "The SHA-1 hash of the blob." }
    }
  }
  ```
* Requires either `file_path` or `blob_id`.

---

## 7. `krusch_git_dependency_graph`

Trace **1-hop file-level** symbol dependencies: retrieve outbound imports, inbound file dependents, and declared symbols for a specific symbol or file path.

* **Alias**: `pg_git_dependency_graph`
* **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "symbol": { "type": "string", "description": "Symbol name to trace callers and dependencies for." },
      "file_path": { "type": "string", "description": "Relative file path (e.g., 'server/git-engine.js')." },
      "repo": { "type": "string", "description": "Repository name." },
      "project": { "type": "string", "description": "Alias for repo." },
      "repository_id": { "type": "number", "description": "Repository ID." }
    }
  }
  ```
* Requires either `symbol` or `file_path`.
