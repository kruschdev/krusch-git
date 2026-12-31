#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError
} from "@modelcontextprotocol/sdk/types.js";

import { 
    getRepositories, 
    getTreeEntries, 
    getBlob, 
    getRepoRootTree,
    searchBlobs,
    searchSymbols,
    getSymbolsForBlob,
    getSymbolGraph,
    resolveBlobContentWithMeta,
    isSensitiveRepoPath,
    filterHydraRowsForSearchType
} from './git-engine.js';

import { getEmbedding, PRIORITY } from '../lib/embedding.js';
import { findUnattestedIdentifiers } from '../lib/graph-bridge.js';
import { isHydraGitEnabled, searchHydraCodeBlobs, getHydraSymbolGraph } from '../lib/hydradb-bridge.js';
import { pool } from '../db/pool.js';
import { existsSync } from 'node:fs';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECTS_ROOT = path.resolve(__dirname, '..', '..');
const MONOREPO_ROOT_ALLOWLIST = new Set(['lib', 'lib-py', 'scripts', 'docs', '.agent']);
const MAX_BLOB_READ_BYTES = 10 * 1024 * 1024;
const MAX_INT4 = 2147483647;
const VALID_SEARCH_TYPES = new Set(['hybrid', 'semantic', 'keyword']);
const SYMBOL_SNAPSHOT_MEMBERSHIP_SQL = `(
    (
        r.active_snapshot_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
    )
    OR EXISTS (
        SELECT 1 FROM repo_files rf
        WHERE rf.repository_id = s.repository_id
          AND rf.file_path = s.file_path
          AND rf.blob_id = s.blob_id
          AND r.active_snapshot_id IS NOT NULL
          AND rf.snapshot_id = r.active_snapshot_id
    )
)`;

function isMissingSchemaError(err) {
    return Boolean(err && (err.code === '42P01' || err.code === '42703'));
}

function isSensitiveRow(row) {
    if (!row || typeof row !== 'object') return false;
    return (
        (row.file_path && isSensitiveRepoPath(row.file_path)) ||
        (row.file_name && isSensitiveRepoPath(row.file_name))
    );
}

function escapesRoot(relPath) {
    return relPath === '..' || relPath.startsWith('..' + path.sep) || path.isAbsolute(relPath);
}

function escapeIlike(value) {
    return String(value).replace(/[\\%_]/g, '\\$&');
}

function formatEdgeSymbols(symbols) {
    if (Array.isArray(symbols) && symbols.length > 0) {
        return ` [${symbols.join(', ')}]`;
    }
    if (typeof symbols === 'string' && symbols.trim().length > 0) {
        return ` [${symbols.trim()}]`;
    }
    return '';
}

function assertNoNullByte(val, label) {
    if (typeof val === 'string' && val.includes('\0')) {
        throw new McpError(ErrorCode.InvalidParams, `Invalid ${label} containing null bytes.`);
    }
}

async function readFileBounded(realTarget, maxBytes = MAX_BLOB_READ_BYTES) {
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
        return null;
    }
    const bytesToRead = Math.min(stat.size, maxBytes);
    const handle = await fs.open(realTarget, 'r');
    try {
        const buffer = Buffer.allocUnsafe(bytesToRead);
        if (bytesToRead === 0) return buffer;
        const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
        return bytesRead < bytesToRead ? buffer.subarray(0, bytesRead) : buffer;
    } finally {
        await handle.close();
    }
}

async function loadMcpToolkit() {
    const siblingMcpUrl = new URL('../../../lib/mcp-server.js', import.meta.url);
    if (existsSync(siblingMcpUrl)) {
        try {
            const mod = await import(siblingMcpUrl.href);
            if (
                typeof mod.defineMcpTool === 'function' &&
                typeof mod.registerMcpHandlers === 'function' &&
                typeof mod.createMcpServer === 'function'
            ) {
                return mod;
            }
        } catch {
            // Fall through to @krusch/toolkit/mcp or standalone CI fallback
        }
    }
    try {
        const mod = await import('@krusch/toolkit/mcp');
        if (
            typeof mod.defineMcpTool === 'function' &&
            typeof mod.registerMcpHandlers === 'function' &&
            typeof mod.createMcpServer === 'function'
        ) {
            return mod;
        }
    } catch {
        // Standalone CI fallback when sibling toolkit is unavailable
    }

    function fallbackDefineMcpTool({
        name,
        title,
        description = '',
        inputSchema = { type: 'object', properties: {} },
        annotations = {},
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint,
        ...rest
    } = {}) {
        const cleanName = String(name || '').trim();
        const rawAnnotations = annotations && typeof annotations === 'object' ? annotations : {};
        return {
            ...rest,
            name: cleanName,
            description: String(description ?? ''),
            inputSchema: inputSchema || { type: 'object', properties: {} },
            annotations: {
                ...rawAnnotations,
                title: String(rawAnnotations.title || title || cleanName),
                readOnlyHint: Boolean(readOnlyHint ?? rawAnnotations.readOnlyHint ?? true),
                destructiveHint: Boolean(destructiveHint ?? rawAnnotations.destructiveHint ?? false),
                idempotentHint: Boolean(idempotentHint ?? rawAnnotations.idempotentHint ?? true),
                openWorldHint: Boolean(openWorldHint ?? rawAnnotations.openWorldHint ?? false)
            }
        };
    }

    function fallbackRegisterMcpHandlers(srv, tools = [], toolHandler, options = {}) {
        const normalizedTools = Array.isArray(tools) ? tools.map(t => fallbackDefineMcpTool(t)) : [];
        const listTools = async () => ({ tools: normalizedTools });
        const callTool = async (request) => {
            const toolName = String(request?.params?.name ?? '');
            const toolArgs = request?.params?.arguments ?? {};
            try {
                return await toolHandler(toolName, toolArgs, request);
            } catch (error) {
                if (
                    options.rethrowMcpError === true &&
                    error &&
                    typeof error === 'object' &&
                    (error instanceof McpError ||
                        error.name === 'McpError' ||
                        (typeof error.code === 'number' && error.code <= -32000))
                ) {
                    throw error;
                }
                const msg = error instanceof Error ? error.message : String(error);
                return {
                    isError: true,
                    content: [{ type: 'text', text: `[Error] Failed executing ${toolName}: ${msg}` }]
                };
            }
        };
        srv.setRequestHandler(ListToolsRequestSchema, listTools);
        srv.setRequestHandler(CallToolRequestSchema, callTool);
        return { server: srv, normalizedTools, listTools, callTool };
    }

    async function fallbackCreateMcpServer(name, version, tools = [], toolHandler, options = {}) {
        const srv = options.server || new Server(
            { name, version },
            { capabilities: options.capabilities || { tools: {} } }
        );
        const handle = fallbackRegisterMcpHandlers(srv, tools, toolHandler, {
            ...options,
            serverName: name
        });
        if (options.connect === false) {
            return handle;
        }
        let transport = options.transport;
        if (!transport) {
            const stdioSpec = '@modelcontextprotocol/sdk/server/' + 'stdio.js';
            const stdioMod = await import(stdioSpec);
            const TransportCtor = Object.values(stdioMod).find(v => typeof v === 'function');
            transport = Reflect.construct(TransportCtor, []);
        }
        await srv.connect(transport);
        console.error(`[${name}] MCP Server started on stdio.`);
        return srv;
    }

    return {
        defineMcpTool: fallbackDefineMcpTool,
        registerMcpHandlers: fallbackRegisterMcpHandlers,
        createMcpServer: fallbackCreateMcpServer
    };
}

const { defineMcpTool, registerMcpHandlers, createMcpServer } = await loadMcpToolkit();

function parsePositiveInt4RepoId(value) {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value >= 1 && value <= MAX_INT4 ? value : null;
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
        const candidate = Number(value.trim());
        return Number.isSafeInteger(candidate) && candidate >= 1 && candidate <= MAX_INT4 ? candidate : null;
    }
    return null;
}

// Helper to resolve repository name/alias to integer ID
async function resolveRepoId(repoParam, repoIdParam) {
    if (repoIdParam !== undefined && repoIdParam !== null) {
        const parsed = parsePositiveInt4RepoId(repoIdParam);
        if (parsed === null) return null;
        const idRes = await pool.query(`SELECT id FROM repositories WHERE id = $1 LIMIT 1`, [parsed]);
        if (idRes.rows.length > 0) {
            return idRes.rows[0].id;
        }
        throw new McpError(ErrorCode.InvalidParams, `Repository '${repoIdParam}' not found.`);
    }
    if (!repoParam) return null;
    const name = String(repoParam).trim();
    if (!name) return null;
    assertNoNullByte(name, 'repo');
    const repoRes = await pool.query(
        `SELECT id FROM repositories WHERE name = $1 OR name = $2 OR name = $3 ORDER BY (name = $1) DESC, id ASC LIMIT 1`,
        [name, name === 'krusch-git' ? 'pg-git' : name, name.replace(/^krusch-/, '')]
    );
    if (repoRes.rows.length > 0) {
        return repoRes.rows[0].id;
    }
    if (/^\d+$/.test(name)) {
        const num = Number(name);
        if (Number.isSafeInteger(num) && num >= 1 && num <= MAX_INT4) {
            const idRes = await pool.query(`SELECT id FROM repositories WHERE id = $1 LIMIT 1`, [num]);
            if (idRes.rows.length > 0) return idRes.rows[0].id;
        }
    }
    return null;
}

// ── Health Check ──────────────────────────────────────────────────────────────
async function verifyDatabase(retries = 3, delayMs = 1000) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            await pool.query('SELECT 1');
            console.error('[krusch-git] Database connection verified.');
            return true;
        } catch (err) {
            console.warn(`[krusch-git] Database connection attempt ${attempt}/${retries} failed: ${err.message}`);
            if (attempt < retries) {
                await new Promise(r => setTimeout(r, delayMs * attempt));
            }
        }
    }
    console.error('[krusch-git] WARNING: Cannot reach PostgreSQL on startup. Server running in resilient mode and will retry on tool requests.');
    return false;
}

// ── MCP Tools & Server ────────────────────────────────────────────────────────
const TOOLS = [
    defineMcpTool({
        name: "krusch_git_list_repos",
        description: "List all available repositories stored in the database.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: { type: "object", properties: {} }
    }),
    defineMcpTool({
        name: "krusch_git_read_tree",
        description: "Read the directory structure (DAG node) of a specific repository. If tree_sha/tree_id is omitted or 'HEAD', reads the root tree of the main branch.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository name (e.g. 'krusch-git', 'krusch-context-mcp')." },
                project: { type: "string", description: "Alias for repo." },
                repository_id: { type: "number", description: "The ID of the repository." },
                tree_sha: { type: "string", description: "Specific SHA-1 tree hash, or 'HEAD' for root tree." },
                tree_id: { type: "string", description: "Legacy alias for tree_sha." }
            }
        }
    }),
    defineMcpTool({
        name: "krusch_git_read_blob",
        description: "Read the source file contents of a specific blob or file path within a repository.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository name (e.g. 'krusch-git', 'krusch-context-mcp')." },
                project: { type: "string", description: "Alias for repo." },
                repository_id: { type: "number", description: "Optional repository ID." },
                file_path: { type: "string", description: "Relative file path within repository." },
                blob_id: { type: "string", description: "The SHA-1 hash of the blob." }
            }
        }
    }),
    defineMcpTool({
        name: "krusch_git_semantic_search",
        description: "Search code files using Hybrid RRF (BM25 + pgvector), pure semantic vector, or keyword search. Results are decayed by age.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "The search query." },
                repo: { type: "string", description: "Repository name to filter search (e.g. 'krusch-git', 'krusch-context-mcp')." },
                project: { type: "string", description: "Alias for repo." },
                repository_id: { type: "number", description: "Optional repository ID." },
                search_type: { 
                    type: "string", 
                    enum: ["hybrid", "semantic", "keyword"], 
                    description: "Search mode: 'hybrid' (BM25 + pgvector RRF, default), 'semantic' (pure vector), or 'keyword' (pure BM25).",
                    default: "hybrid" 
                },
                limit: { type: "number", description: "Number of results to return.", default: 5 }
            },
            required: ["query"]
        }
    }),
    defineMcpTool({
        name: "krusch_git_search_symbols",
        description: "Search for specific code symbols (functions, classes, methods, routes, markdown sections) across repositories with exact match boost, signatures, and line ranges.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Function, class, markdown heading, or symbol name to search for." },
                repo: { type: "string", description: "Repository name to filter search." },
                project: { type: "string", description: "Alias for repo." },
                symbol_type: { type: "string", enum: ["function", "class", "method", "route", "type", "variable", "section"], description: "Optional filter for symbol type." },
                limit: { type: "number", description: "Max symbols to return.", default: 10 },
                repository_id: { type: "number", description: "Optional repository ID." }
            },
            required: ["query"]
        }
    }),
    defineMcpTool({
        name: "krusch_git_file_symbols",
        description: "List all code symbols (functions, classes, methods, routes) declared inside a specific file or blob.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                repo: { type: "string", description: "Repository name." },
                project: { type: "string", description: "Alias for repo." },
                repository_id: { type: "number", description: "Optional repository ID." },
                file_path: { type: "string", description: "Relative file path within repository." },
                blob_id: { type: "string", description: "The SHA-1 hash of the blob." }
            }
        }
    }),
    defineMcpTool({
        name: "krusch_git_dependency_graph",
        description: "Trace symbol dependencies: retrieve outbound imports, inbound callers/dependents, and declared symbols for a specific symbol or file path.",
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
        },
        inputSchema: {
            type: "object",
            properties: {
                symbol: { type: "string", description: "Symbol name to trace callers and dependencies for." },
                file_path: { type: "string", description: "Relative file path (e.g., 'server/git-engine.js')." },
                repo: { type: "string", description: "Repository name." },
                project: { type: "string", description: "Alias for repo." },
                repository_id: { type: "number", description: "Repository ID." }
            }
        }
    })
];

async function dispatchGitTool(rawToolName, rawArgs = {}) {
    const rawName = String(rawToolName || '');
    const name = rawName.replace(/^pg_git_/, 'krusch_git_');
    if (rawName.startsWith('pg_git_')) {
        console.error(`[krusch-git] Notice: Tool '${rawName}' is aliased to '${name}'.`);
    }
    const args = rawArgs || {};

    try {
        if (name === "krusch_git_list_repos") {
            const repos = await getRepositories();
            const output = repos.map(r => `ID: ${r.id} | Name: ${r.name} | Desc: ${r.description}`).join('\n');
            return {
                content: [{ type: "text", text: output || "No repositories found." }]
            };
        } else if (name === "krusch_git_read_tree") {
            const repoParam = args.repo || args.project;
            const resolvedRepoId = await resolveRepoId(repoParam, args.repository_id);
            if (!resolvedRepoId) {
                throw new McpError(ErrorCode.InvalidParams, "Either 'repo' (name) or 'repository_id' is required.");
            }

            let targetTree = args.tree_sha || args.tree_id;
            if (targetTree !== undefined && targetTree !== null) {
                assertNoNullByte(String(targetTree), 'tree_sha');
            }
            if (!targetTree || targetTree === 'HEAD') {
                targetTree = await getRepoRootTree(resolvedRepoId);
                if (!targetTree) {
                    return { content: [{ type: "text", text: `No 'main' branch or root tree found for repository ${resolvedRepoId}. It may be empty or unindexed.` }] };
                }
            }
            
            const entries = await getTreeEntries(targetTree, resolvedRepoId);
            if (!entries || entries.length === 0) {
                return { content: [{ type: "text", text: `Tree ${targetTree} is empty or does not exist.` }] };
            }
            
            const output = entries.map(e => `[${e.type.toUpperCase()}] ${e.name} (Object ID: ${e.object_id})`).join('\n');
            return { content: [{ type: "text", text: `Tree contents for ${targetTree} (repo: ${repoParam || resolvedRepoId}):\n\n${output}` }] };

        } else if (name === "krusch_git_read_blob") {
            const { blob_id, file_path, repo, project, repository_id } = args;
            if (!blob_id && !file_path) {
                throw new McpError(ErrorCode.InvalidParams, "Either 'blob_id' or 'file_path' is required.");
            }
            if (blob_id !== undefined && blob_id !== null) {
                assertNoNullByte(String(blob_id), 'blob_id');
            }
            const cleanFilePath = file_path ? String(file_path).trim().replace(/^[/\\]+/, '') : null;
            if (cleanFilePath && cleanFilePath.includes('\0')) {
                throw new McpError(ErrorCode.InvalidParams, "Invalid file_path containing null bytes.");
            }
            if (cleanFilePath && isSensitiveRepoPath(cleanFilePath)) {
                throw new McpError(ErrorCode.InvalidParams, `Access denied: sensitive file path '${cleanFilePath}' is blocked.`);
            }
            if (cleanFilePath) {
                const virtualRoot = path.resolve(PROJECTS_ROOT, '__repo__');
                const normalizedTarget = path.resolve(virtualRoot, cleanFilePath.replace(/\\/g, '/'));
                const relToVirtual = path.relative(virtualRoot, normalizedTarget);
                if (escapesRoot(relToVirtual) || relToVirtual === '') {
                    throw new McpError(ErrorCode.InvalidParams, `Access denied: '${cleanFilePath}' escapes repository root.`);
                }
            }

            let blob = null;
            let resolvedRepoId = null;

            if (blob_id) {
                const repoParam = repo || project;
                const hasExplicitRepo = Boolean((repoParam && String(repoParam).trim()) || (repository_id !== undefined && repository_id !== null));
                if (hasExplicitRepo) {
                    resolvedRepoId = await resolveRepoId(repoParam, repository_id);
                    if (!resolvedRepoId) {
                        throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
                    }
                }
                blob = await getBlob(blob_id, undefined, resolvedRepoId, cleanFilePath);
                if (!blob && resolvedRepoId) {
                    const globalBlob = await getBlob(blob_id);
                    if (globalBlob) {
                        throw new McpError(ErrorCode.InvalidParams, `Blob '${blob_id}' does not belong to repository ${resolvedRepoId}.`);
                    }
                }
                if (blob && resolvedRepoId && Number(blob.repository_id) !== Number(resolvedRepoId)) {
                    throw new McpError(ErrorCode.InvalidParams, `Blob '${blob_id}' does not belong to repository ${resolvedRepoId}.`);
                }
            } else if (cleanFilePath) {
                const repoParam = repo || project;
                const rawRepoStr = repoParam ? String(repoParam).trim() : '';
                if (rawRepoStr) {
                    assertNoNullByte(rawRepoStr, 'repo');
                    if (rawRepoStr.includes('/') || rawRepoStr.includes('\\') || rawRepoStr === '.' || rawRepoStr === '..') {
                        throw new McpError(ErrorCode.InvalidParams, `Access denied: invalid repository name '${rawRepoStr}'.`);
                    }
                }
                const hasExplicitRepo = Boolean(rawRepoStr || (repository_id !== undefined && repository_id !== null));
                resolvedRepoId = await resolveRepoId(repoParam, repository_id);
                const isAllowlistedMonorepo = Boolean(
                    rawRepoStr &&
                    MONOREPO_ROOT_ALLOWLIST.has(path.basename(rawRepoStr)) &&
                    (repository_id === undefined || repository_id === null)
                );
                if (hasExplicitRepo && !resolvedRepoId && !isAllowlistedMonorepo) {
                    throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
                }
                if (!hasExplicitRepo || resolvedRepoId) {
                    let blobRes;
                    try {
                        blobRes = await pool.query(`
                            SELECT b.*,
                                   rf.repository_id,
                                   rf.file_path,
                                   rf.file_name,
                                   rf.last_seen_at,
                                   r.name AS project
                            FROM repo_files rf
                            JOIN blobs b ON b.id = rf.blob_id
                            JOIN repositories r ON r.id = rf.repository_id
                            WHERE r.active_snapshot_id IS NOT NULL
                              AND rf.snapshot_id = r.active_snapshot_id
                              AND (rf.file_path = $1 OR rf.file_path = $2 OR rf.file_name = $1)
                              ${resolvedRepoId ? 'AND rf.repository_id = $3' : ''}
                            ORDER BY CASE WHEN rf.file_path = $1 OR rf.file_path = $2 THEN 0 ELSE 1 END ASC,
                                     rf.last_seen_at DESC,
                                     rf.file_path ASC
                            LIMIT 1
                        `, resolvedRepoId ? [cleanFilePath, file_path, resolvedRepoId] : [cleanFilePath, file_path]);
                    } catch (schemaErr) {
                        if (!schemaErr || (schemaErr.code !== '42P01' && schemaErr.code !== '42703')) {
                            throw schemaErr;
                        }
                        blobRes = { rows: [] };
                    }

                    if (!blobRes.rows.length) {
                        // Fall back to legacy blobs only for repos that have never entered snapshot management (or pre-006 schema)
                        try {
                            blobRes = await pool.query(`
                                SELECT b.*, r.name AS project
                                FROM blobs b
                                JOIN repositories r ON b.repository_id = r.id
                                WHERE r.active_snapshot_id IS NULL
                                  AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                                  AND (b.file_path = $1 OR b.file_path = $2 OR b.file_name = $1)
                                  ${resolvedRepoId ? 'AND b.repository_id = $3' : ''}
                                ORDER BY CASE WHEN b.file_path = $1 OR b.file_path = $2 THEN 0 ELSE 1 END ASC,
                                         b.last_seen_at DESC,
                                         b.file_path ASC
                                LIMIT 1
                            `, resolvedRepoId ? [cleanFilePath, file_path, resolvedRepoId] : [cleanFilePath, file_path]);
                        } catch (legacyErr) {
                            if (!legacyErr || (legacyErr.code !== '42P01' && legacyErr.code !== '42703')) {
                                throw legacyErr;
                            }
                            blobRes = await pool.query(`
                                SELECT b.*, r.name AS project
                                FROM blobs b
                                JOIN repositories r ON b.repository_id = r.id
                                WHERE (b.file_path = $1 OR b.file_path = $2 OR b.file_name = $1)
                                  ${resolvedRepoId ? 'AND b.repository_id = $3' : ''}
                                ORDER BY CASE WHEN b.file_path = $1 OR b.file_path = $2 THEN 0 ELSE 1 END ASC,
                                         b.last_seen_at DESC,
                                         b.file_path ASC
                                LIMIT 1
                            `, resolvedRepoId ? [cleanFilePath, file_path, resolvedRepoId] : [cleanFilePath, file_path]);
                        }
                    }

                    if (blobRes.rows.length > 0) {
                        blob = blobRes.rows[0];
                    }
                }
            }

            if (blob && ((blob.file_path && isSensitiveRepoPath(blob.file_path)) || (blob.file_name && isSensitiveRepoPath(blob.file_name)))) {
                throw new McpError(ErrorCode.InvalidParams, `Access denied: sensitive file path is blocked.`);
            }

            // Direct filesystem fallback if unindexed or pointer resolution needs local disk
            if (!blob && cleanFilePath && (repo || project)) {
                const rawProject = String(repo || project).trim();
                assertNoNullByte(rawProject, 'repo');
                if (rawProject.includes('/') || rawProject.includes('\\') || rawProject === '.' || rawProject === '..') {
                    throw new McpError(ErrorCode.InvalidParams, `Access denied: invalid repository name '${rawProject}'.`);
                }
                const safeProject = path.basename(rawProject);
                
                if (safeProject && safeProject !== '.' && safeProject !== '..') {
                    const projectDir = path.resolve(PROJECTS_ROOT, safeProject);
                    const targetPath = path.resolve(projectDir, cleanFilePath);
                    const relToProject = path.relative(projectDir, targetPath);

                    if (escapesRoot(relToProject) || relToProject === '') {
                        throw new McpError(ErrorCode.InvalidParams, `Access denied: '${cleanFilePath}' escapes repository root.`);
                    }

                    // Require indexed repo ID for PROJECTS_ROOT fallback, or allowlisted root dir for monorepo root fallback
                    const allowMonorepoDir = MONOREPO_ROOT_ALLOWLIST.has(safeProject);
                    const MONOREPO_ROOT = path.resolve(PROJECTS_ROOT, '..');
                    const altProjectDir = allowMonorepoDir ? path.resolve(MONOREPO_ROOT, safeProject) : null;
                    const altPath = altProjectDir ? path.resolve(altProjectDir, cleanFilePath) : null;
                    const relToAlt = altProjectDir ? path.relative(altProjectDir, altPath) : null;

                    let chosenTarget = null;
                    let baseDir = null;

                    if (resolvedRepoId) {
                        try {
                            const st = await fs.stat(targetPath);
                            if (st.isFile()) {
                                chosenTarget = targetPath;
                                baseDir = projectDir;
                            }
                        } catch {
                            // Fall through to allowlisted monorepo fallback
                        }
                    }

                    if (!chosenTarget && allowMonorepoDir && relToAlt !== null && !escapesRoot(relToAlt) && relToAlt !== '') {
                        try {
                            const st = await fs.stat(altPath);
                            if (st.isFile()) {
                                chosenTarget = altPath;
                                baseDir = altProjectDir;
                            }
                        } catch {
                            // Not found in allowlisted monorepo directory
                        }
                    }

                    if (chosenTarget && baseDir) {
                        try {
                            const realBaseDir = await fs.realpath(baseDir);
                            const realPath = await fs.realpath(chosenTarget);
                            const relReal = path.relative(realBaseDir, realPath);
                            if (escapesRoot(relReal) || relReal === '') {
                                throw new McpError(ErrorCode.InvalidParams, `Access denied: symlink points outside repository.`);
                            }
                            if (isSensitiveRepoPath(relReal)) {
                                throw new McpError(ErrorCode.InvalidParams, `Access denied: symlink resolves to sensitive file path.`);
                            }

                            const buffer = await readFileBounded(realPath, MAX_BLOB_READ_BYTES);
                            if (!buffer) {
                                throw new McpError(ErrorCode.InvalidParams, `Blob or file '${blob_id || file_path}' not found.`);
                            }
                            if (buffer.subarray(0, 1024).includes(0)) {
                                return { content: [{ type: "text", text: `[Binary file: ${path.basename(cleanFilePath)} (${buffer.length} bytes)]` }] };
                            }
                            let textContent = buffer.toString('utf-8');
                            if (textContent.length > 500000) {
                                textContent = textContent.slice(0, 500000) + `\n\n... [Content truncated: file size (${buffer.length} bytes) exceeds limit]`;
                            }
                            return { content: [{ type: "text", text: textContent }] };
                        } catch (e) {
                            if (e instanceof McpError) throw e;
                        }
                    }
                }
            }

            if (!blob) {
                throw new McpError(ErrorCode.InvalidParams, `Blob or file '${blob_id || file_path}' not found.`);
            }
            
            const { buffer, contentSource, contentDrifted } = await resolveBlobContentWithMeta(blob);
            if (!buffer) {
                throw new McpError(ErrorCode.InternalError, `Failed to resolve content for blob ${blob.id || file_path}.`);
            }
            const driftNote = (contentSource === 'pointer' && contentDrifted)
                ? `\n\n[WARNING: Pointer file content on disk has drifted from indexed SHA-1 ${blob.id}. Re-index to refresh symbols and line ranges.]`
                : '';
            if (buffer.subarray(0, 1024).includes(0)) {
                return { content: [{ type: "text", text: `[Binary file: ${blob.file_name || file_path} (${buffer.length} bytes)]${driftNote}` }] };
            }
            let textContent = buffer.toString('utf-8');
            if (textContent.length > 500000) {
                textContent = textContent.slice(0, 500000) + `\n\n... [Content truncated: file size (${buffer.length} bytes) exceeds limit]`;
            }
            return { content: [{ type: "text", text: `${textContent}${driftNote}` }] };
            
        } else if (name === "krusch_git_semantic_search") {
            const { repository_id, project, repo } = args;
            const search_type = args.search_type === undefined ? "hybrid" : String(args.search_type).trim().toLowerCase();
            if (!VALID_SEARCH_TYPES.has(search_type)) {
                throw new McpError(ErrorCode.InvalidParams, "Parameter 'search_type' must be 'hybrid', 'semantic', or 'keyword'.");
            }
            const searchQuery = String(args.query || '').trim();
            assertNoNullByte(searchQuery, 'query');
            if (!searchQuery) {
                throw new McpError(ErrorCode.InvalidParams, "Parameter 'query' cannot be empty.");
            }
            const rawLimit = Math.trunc(Number(args.limit));
            const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 5), 50);
            
            const repoParam = repo || project;
            const preservedRepoName = repoParam && String(repoParam).trim() ? String(repoParam).trim() : null;
            if (preservedRepoName) assertNoNullByte(preservedRepoName, 'repo');
            const hasExplicitRepo = Boolean(preservedRepoName || (repository_id !== undefined && repository_id !== null));
            let resolvedRepoId = null;
            try {
                resolvedRepoId = await resolveRepoId(repoParam, repository_id);
            } catch (pgErr) {
                if (pgErr instanceof McpError || pgErr?.name === 'McpError') throw pgErr;
                if (isHydraGitEnabled()) {
                    const rawHydraResults = (await searchHydraCodeBlobs(
                        searchQuery,
                        limit,
                        preservedRepoName || (repository_id != null ? String(repository_id) : null),
                        { search_type }
                    )).filter(r => !isSensitiveRow(r));
                    const hydraResults = filterHydraRowsForSearchType(rawHydraResults, searchQuery, search_type);
                    if (hydraResults.length === 0) {
                        return { content: [{ type: "text", text: "No relevant files found." }] };
                    }
                    let output = `=== 🔍 ${search_type.toUpperCase()} Search Results (HydraDB fallback — ${search_type} requested) ===\n`;
                    for (const r of hydraResults) {
                        const dateStr = r.last_seen_at ? new Date(r.last_seen_at).toISOString().split('T')[0] : 'unknown';
                        const projectTag = r.project ? `[${r.project}]` : '';
                        const pathStr = r.file_path ? ` | Path: ${r.file_path}` : '';
                        output += `\n--- Match (Score: ${Number(r.similarity).toFixed(3)}) | ${projectTag} ${r.file_name}${pathStr} | Seen: ${dateStr} ---\n`;
                        output += (r.summary || '(no preview)') + '\n';
                    }
                    const unattested = findUnattestedIdentifiers(searchQuery, hydraResults);
                    if (unattested.length > 0) {
                        output += `\nNote — Unattested query identifiers not found in top matches: ${unattested.join(', ')}\n`;
                    }
                    return { content: [{ type: "text", text: output }] };
                }
                throw pgErr;
            }
            if (hasExplicitRepo && !resolvedRepoId) {
                throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
            }
            
            let vector = null;
            let embeddingAttempted = false;
            if (search_type !== "keyword") {
                embeddingAttempted = true;
                vector = await getEmbedding(searchQuery, PRIORITY.HIGH, { mode: 'query' });
            }
            
            const results = await searchBlobs(searchQuery, limit, resolvedRepoId, {
                search_type,
                vector,
                embeddingAttempted
            });
            
            if (results.length === 0) {
                return { content: [{ type: "text", text: "No relevant files found." }] };
            }
            
            let output = `=== 🔍 ${search_type.toUpperCase()} Search Results ===\n`;
            for (const r of results) {
                const dateStr = r.last_seen_at ? new Date(r.last_seen_at).toISOString().split('T')[0] : 'unknown';
                const projectTag = r.project ? `[${r.project}]` : '';
                const pathStr = r.file_path ? ` | Path: ${r.file_path}` : '';
                const bridgeTag = r._isBridgeHop ? ` [Graph Bridge via ${r._bridgeVia}]` : '';
                output += `\n--- Match (Score: ${Number(r.similarity).toFixed(3)})${bridgeTag} | ${projectTag} ${r.file_name}${pathStr} | Seen: ${dateStr} ---\n`;
                output += (r.summary || '(no preview)') + '\n';
            }
            const unattested = findUnattestedIdentifiers(searchQuery, results);
            if (unattested.length > 0) {
                output += `\nNote — Unattested query identifiers not found in top matches: ${unattested.join(', ')}\n`;
            }
            return { content: [{ type: "text", text: output }] };

        } else if (name === "krusch_git_search_symbols") {
            const { repository_id, project, repo, symbol_type } = args;
            const searchQuery = String(args.query || '').trim();
            assertNoNullByte(searchQuery, 'query');
            if (!searchQuery) {
                throw new McpError(ErrorCode.InvalidParams, "Parameter 'query' cannot be empty.");
            }
            const rawLimit = Math.trunc(Number(args.limit));
            const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 10), 100);
            
            const repoParam = repo || project;
            const preservedRepoName = repoParam && String(repoParam).trim() ? String(repoParam).trim() : null;
            if (preservedRepoName) assertNoNullByte(preservedRepoName, 'repo');
            const hasExplicitRepo = Boolean(preservedRepoName || (repository_id !== undefined && repository_id !== null));
            let resolvedRepoId = null;
            try {
                resolvedRepoId = await resolveRepoId(repoParam, repository_id);
            } catch (pgErr) {
                if (pgErr instanceof McpError || pgErr?.name === 'McpError') throw pgErr;
                if (isHydraGitEnabled()) {
                    const hydraResults = (await searchHydraCodeBlobs(searchQuery, limit, preservedRepoName || (repository_id != null ? String(repository_id) : null)))
                        .filter(r => !isSensitiveRow(r));
                    if (hydraResults.length === 0) {
                        return { content: [{ type: "text", text: `No symbols matching '${searchQuery}' found (HydraDB fallback).` }] };
                    }
                    let output = `=== 🔍 SYMBOL Search Results (HydraDB file fallback) ===\n`;
                    if (symbol_type) {
                        output += `Note: HydraDB file fallback cannot filter by symbol_type '${symbol_type}'.\n`;
                    }
                    for (const r of hydraResults) {
                        const dateStr = r.last_seen_at ? new Date(r.last_seen_at).toISOString().split('T')[0] : 'unknown';
                        const projectTag = r.project ? `[${r.project}]` : '';
                        const pathStr = r.file_path ? ` | Path: ${r.file_path}` : '';
                        output += `\n--- Match (Score: ${Number(r.similarity).toFixed(3)}) | ${projectTag} ${r.file_name}${pathStr} | Seen: ${dateStr} ---\n`;
                        output += (r.summary || '(no preview)') + '\n';
                    }
                    const unattested = findUnattestedIdentifiers(searchQuery, hydraResults);
                    if (unattested.length > 0) {
                        output += `\nNote — Unattested query identifiers not found in top matches: ${unattested.join(', ')}\n`;
                    }
                    return { content: [{ type: "text", text: output }] };
                }
                throw pgErr;
            }
            if (hasExplicitRepo && !resolvedRepoId) {
                throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
            }

            const symbols = await searchSymbols(searchQuery, limit, resolvedRepoId, { symbol_type });
            if (symbols.length === 0) {
                return { content: [{ type: "text", text: `No symbols matching '${searchQuery}' found.` }] };
            }

            let output = `=== 🧩 Code Symbols Matching '${searchQuery}' ===\n`;
            for (const s of symbols) {
                const proj = s.project ? `[${s.project}] ` : '';
                const hashTag = s.symbol_hash ? ` | hash:${s.symbol_hash.slice(0, 12)}` : '';
                output += `\n--- ${proj}${s.file_path}:${s.start_line}-${s.end_line} | ${s.symbol_type.toUpperCase()}: ${s.symbol_name}${hashTag} ---\n`;
                if (s.signature) output += `Signature: ${s.signature}\n`;
                if (s.content) {
                    const snippet = s.content.length > 300 ? s.content.substring(0, 300) + '...' : s.content;
                    output += `Preview:\n${snippet}\n`;
                }
            }
            return { content: [{ type: "text", text: output }] };

        } else if (name === "krusch_git_file_symbols") {
            const { blob_id, file_path, repo, project, repository_id } = args;
            if (!blob_id && !file_path) {
                throw new McpError(ErrorCode.InvalidParams, "Either 'file_path' or 'blob_id' is required.");
            }
            const cleanFilePath = file_path ? String(file_path).trim().replace(/^[/\\]+/, '') : null;
            if (cleanFilePath && cleanFilePath.includes('\0')) {
                throw new McpError(ErrorCode.InvalidParams, "Invalid file_path containing null bytes.");
            }

            let symbols = [];

            if (blob_id) {
                assertNoNullByte(String(blob_id), 'blob_id');
                const repoParam = repo || project;
                const hasExplicitRepo = Boolean((repoParam && String(repoParam).trim()) || (repository_id !== undefined && repository_id !== null));
                let resolvedRepoId = null;
                if (hasExplicitRepo) {
                    resolvedRepoId = await resolveRepoId(repoParam, repository_id);
                    if (!resolvedRepoId) {
                        throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
                    }
                }
                const blobSyms = await getSymbolsForBlob(blob_id, resolvedRepoId, cleanFilePath);
                symbols = resolvedRepoId
                    ? blobSyms.filter(s => Number(s.repository_id) === Number(resolvedRepoId))
                    : blobSyms;
            } else if (cleanFilePath) {
                const repoParam = repo || project;
                const hasExplicitRepo = Boolean((repoParam && String(repoParam).trim()) || (repository_id !== undefined && repository_id !== null));
                const resolvedRepoId = await resolveRepoId(repoParam, repository_id);
                if (hasExplicitRepo && !resolvedRepoId) {
                    throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
                }
                const rawFilePath = String(file_path).trim();
                const escapedSuffix = escapeIlike(cleanFilePath);

                let matchRes;
                // Resolve exact file identity first against active repo_files (or legacy never-managed blobs)
                // so a real symbol-free file (e.g., index.js) never falls through to suffix matches (e.g., pkg/index.js).
                try {
                    matchRes = await pool.query(`
                        SELECT DISTINCT rf.repository_id, rf.file_path
                        FROM repo_files rf
                        JOIN repositories r ON r.id = rf.repository_id
                        WHERE r.active_snapshot_id IS NOT NULL
                          AND rf.snapshot_id = r.active_snapshot_id
                          AND (rf.file_path = $1 OR rf.file_path = $2)
                          ${resolvedRepoId ? 'AND rf.repository_id = $3' : ''}
                        UNION
                        SELECT DISTINCT b.repository_id, b.file_path
                        FROM blobs b
                        JOIN repositories r ON r.id = b.repository_id
                        WHERE r.active_snapshot_id IS NULL
                          AND NOT EXISTS (SELECT 1 FROM repo_snapshots rs WHERE rs.repository_id = r.id)
                          AND (b.file_path = $1 OR b.file_path = $2)
                          ${resolvedRepoId ? 'AND b.repository_id = $3' : ''}
                        ORDER BY repository_id ASC, file_path ASC
                        LIMIT 2
                    `, resolvedRepoId ? [cleanFilePath, rawFilePath, resolvedRepoId] : [cleanFilePath, rawFilePath]);
                } catch (schemaErr) {
                    if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                    matchRes = await pool.query(`
                        SELECT DISTINCT b.repository_id, b.file_path
                        FROM blobs b
                        WHERE (b.file_path = $1 OR b.file_path = $2)
                          ${resolvedRepoId ? 'AND b.repository_id = $3' : ''}
                        ORDER BY b.repository_id ASC, b.file_path ASC
                        LIMIT 2
                    `, resolvedRepoId ? [cleanFilePath, rawFilePath, resolvedRepoId] : [cleanFilePath, rawFilePath]);
                }

                if (matchRes.rows.length === 0) {
                    try {
                        matchRes = await pool.query(`
                            SELECT DISTINCT s.repository_id, s.file_path
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE (s.file_path = $1 OR s.file_path = $2)
                              AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                              ${resolvedRepoId ? 'AND s.repository_id = $3' : ''}
                            ORDER BY s.repository_id ASC, s.file_path ASC
                            LIMIT 2
                        `, resolvedRepoId ? [cleanFilePath, rawFilePath, resolvedRepoId] : [cleanFilePath, rawFilePath]);
                    } catch (schemaErr) {
                        if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                        matchRes = await pool.query(`
                            SELECT DISTINCT s.repository_id, s.file_path
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE (s.file_path = $1 OR s.file_path = $2)
                              ${resolvedRepoId ? 'AND s.repository_id = $3' : ''}
                            ORDER BY s.repository_id ASC, s.file_path ASC
                            LIMIT 2
                        `, resolvedRepoId ? [cleanFilePath, rawFilePath, resolvedRepoId] : [cleanFilePath, rawFilePath]);
                    }
                }

                if (matchRes.rows.length === 0) {
                    try {
                        matchRes = await pool.query(`
                            SELECT DISTINCT s.repository_id, s.file_path
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE s.file_path ILIKE '%/' || $1 ESCAPE '\\'
                              AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                              ${resolvedRepoId ? 'AND s.repository_id = $2' : ''}
                            ORDER BY s.repository_id ASC, s.file_path ASC
                            LIMIT 2
                        `, resolvedRepoId ? [escapedSuffix, resolvedRepoId] : [escapedSuffix]);
                    } catch (schemaErr) {
                        if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                        matchRes = await pool.query(`
                            SELECT DISTINCT s.repository_id, s.file_path
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE s.file_path ILIKE '%/' || $1 ESCAPE '\\'
                              ${resolvedRepoId ? 'AND s.repository_id = $2' : ''}
                            ORDER BY s.repository_id ASC, s.file_path ASC
                            LIMIT 2
                        `, resolvedRepoId ? [escapedSuffix, resolvedRepoId] : [escapedSuffix]);
                    }
                }

                if (matchRes.rows.length > 1) {
                    const labels = matchRes.rows.map(r => `${r.repository_id}:${r.file_path}`).join(', ');
                    throw new McpError(
                        ErrorCode.InvalidParams,
                        `Ambiguous file_path '${cleanFilePath}' matches multiple files (${labels}). Specify 'repo' or full 'file_path'.`
                    );
                }

                if (matchRes.rows.length === 1) {
                    const targetRepoId = matchRes.rows[0].repository_id;
                    const targetFilePath = matchRes.rows[0].file_path;
                    let symRes;
                    try {
                        symRes = await pool.query(`
                            SELECT DISTINCT ON (s.repository_id, s.file_path, s.start_line, s.symbol_name, s.symbol_type)
                                s.*, r.name AS project
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE s.repository_id = $1
                              AND s.file_path = $2
                              AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                            ORDER BY s.repository_id ASC, s.file_path ASC, s.start_line ASC, s.symbol_name ASC, s.symbol_type ASC, s.id DESC
                        `, [targetRepoId, targetFilePath]);
                    } catch (schemaErr) {
                        if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                        symRes = await pool.query(`
                            SELECT DISTINCT ON (s.repository_id, s.file_path, s.start_line, s.symbol_name, s.symbol_type)
                                s.*, r.name AS project
                            FROM code_symbols s
                            JOIN repositories r ON r.id = s.repository_id
                            WHERE s.repository_id = $1
                              AND s.file_path = $2
                            ORDER BY s.repository_id ASC, s.file_path ASC, s.start_line ASC, s.symbol_name ASC, s.symbol_type ASC, s.id DESC
                        `, [targetRepoId, targetFilePath]);
                    }
                    symbols = symRes.rows.filter(s => !isSensitiveRepoPath(s.file_path));
                } else {
                    symbols = [];
                }
            }

            if (symbols.length === 0) {
                return { content: [{ type: "text", text: `No symbols found for ${blob_id || file_path || 'file'}.` }] };
            }

            let output = `=== 🧩 Symbols in ${file_path || blob_id} ===\n`;
            for (const s of symbols) {
                const hashTag = s.symbol_hash ? ` (hash:${s.symbol_hash.slice(0, 12)})` : '';
                output += `• L${s.start_line}-L${s.end_line} [${s.symbol_type}] ${s.symbol_name}${hashTag}: ${s.signature || ''}\n`;
            }
            return { content: [{ type: "text", text: output }] };

        } else if (name === "krusch_git_dependency_graph") {
            const { file_path, symbol, repository_id, project, repo } = args;

            let targetFilePath = file_path ? String(file_path).trim().replace(/^[/\\]+/, '') : null;
            let targetSymbol = symbol ? String(symbol).trim() : null;

            if ((targetFilePath && targetFilePath.includes('\0')) || (targetSymbol && targetSymbol.includes('\0'))) {
                throw new McpError(ErrorCode.InvalidParams, "Invalid file_path containing null bytes.");
            }

            const repoParam = repo || project;
            const preservedRepoName = repoParam && String(repoParam).trim() ? String(repoParam).trim() : null;
            if (preservedRepoName) assertNoNullByte(preservedRepoName, 'repo');
            const hasExplicitRepo = Boolean(preservedRepoName || (repository_id !== undefined && repository_id !== null));
            let resolvedRepoId = null;
            let forceHydraGraphByName = false;
            try {
                resolvedRepoId = await resolveRepoId(repoParam, repository_id);
            } catch (pgErr) {
                if (pgErr instanceof McpError || pgErr?.name === 'McpError') throw pgErr;
                if (isHydraGitEnabled() && targetFilePath && hasExplicitRepo) {
                    if (repository_id !== undefined && repository_id !== null) {
                        const parsed = parsePositiveInt4RepoId(repository_id);
                        if (parsed === null) {
                            throw new McpError(ErrorCode.InvalidParams, `Repository '${repository_id}' not found.`);
                        }
                        resolvedRepoId = parsed;
                    } else {
                        resolvedRepoId = preservedRepoName;
                        forceHydraGraphByName = true;
                    }
                } else {
                    throw pgErr;
                }
            }
            if (hasExplicitRepo && !resolvedRepoId) {
                throw new McpError(ErrorCode.InvalidParams, `Repository '${repoParam || repository_id}' not found.`);
            }

            // If symbol is passed without file_path, look up the authoritative file declaration
            if (!targetFilePath && targetSymbol) {
                let symRes;
                try {
                    symRes = await pool.query(
                        `SELECT file_path, repository_id FROM code_symbols s
                         JOIN repositories r ON r.id = s.repository_id
                         WHERE LOWER(s.symbol_name) = LOWER($1)
                           AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                           ${resolvedRepoId ? 'AND s.repository_id = $2' : ''}
                         ORDER BY (s.symbol_name = $1) DESC, s.id DESC LIMIT 1`,
                        resolvedRepoId ? [targetSymbol, resolvedRepoId] : [targetSymbol]
                    );
                } catch (schemaErr) {
                    if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                    symRes = await pool.query(
                        `SELECT file_path, repository_id FROM code_symbols s
                         WHERE LOWER(s.symbol_name) = LOWER($1) ${resolvedRepoId ? 'AND s.repository_id = $2' : ''}
                         ORDER BY (s.symbol_name = $1) DESC, s.id DESC LIMIT 1`,
                        resolvedRepoId ? [targetSymbol, resolvedRepoId] : [targetSymbol]
                    );
                }
                if (symRes.rows.length > 0) {
                    targetFilePath = symRes.rows[0].file_path;
                    if (!resolvedRepoId) resolvedRepoId = symRes.rows[0].repository_id;
                } else {
                    return { content: [{ type: "text", text: `Symbol '${targetSymbol}' not found in indexed repositories.` }] };
                }
            }

            if (!targetFilePath) {
                throw new McpError(ErrorCode.InvalidParams, "Either 'symbol' or 'file_path' is required.");
            }

            if (!resolvedRepoId) {
                let repoFind;
                try {
                    repoFind = await pool.query(
                        `SELECT s.repository_id FROM code_symbols s
                         JOIN repositories r ON r.id = s.repository_id
                         WHERE (s.file_path = $1 OR s.file_path = $2)
                           AND ${SYMBOL_SNAPSHOT_MEMBERSHIP_SQL}
                         ORDER BY s.id DESC LIMIT 1`,
                        [targetFilePath, file_path]
                    );
                } catch (schemaErr) {
                    if (!isMissingSchemaError(schemaErr)) throw schemaErr;
                    repoFind = await pool.query(
                        `SELECT repository_id FROM code_symbols WHERE file_path = $1 OR file_path = $2 ORDER BY id DESC LIMIT 1`,
                        [targetFilePath, file_path]
                    );
                }
                if (repoFind.rows.length > 0) {
                    resolvedRepoId = repoFind.rows[0].repository_id;
                } else {
                    throw new McpError(ErrorCode.InvalidParams, "Either repository_id or valid repo/project name is required.");
                }
            }

            const graph = forceHydraGraphByName
                ? await getHydraSymbolGraph(targetFilePath, preservedRepoName, {
                    repoName: preservedRepoName
                })
                : await getSymbolGraph(targetFilePath, resolvedRepoId, {
                    repoName: repoParam || undefined
                });
            let output = `=== 🕸️ Dependency Graph for ${targetFilePath}${targetSymbol ? ` (focus: ${targetSymbol})` : ''} ===\n\n`;

            if (targetSymbol) {
                const matching = graph.symbols.filter(s => s.symbol_name === targetSymbol || s.symbol_name.toLowerCase() === targetSymbol.toLowerCase());
                if (matching.length > 0) {
                    output += `🎯 Target Symbol Definition:\n`;
                    for (const m of matching) {
                        const hashTag = m.symbol_hash ? ` | hash:${m.symbol_hash.slice(0, 12)}` : '';
                        output += `  • [${m.symbol_type.toUpperCase()}] ${m.symbol_name} (L${m.start_line}-L${m.end_line})${hashTag}${m.signature ? ` | ${m.signature}` : ''}\n`;
                    }
                    output += '\n';
                }
            }

            output += `📦 Declared Symbols (${graph.symbols.length}):\n`;
            if (graph.symbols.length === 0) {
                output += `  (none)\n`;
            } else {
                for (const s of graph.symbols) {
                    const hashTag = s.symbol_hash ? ` [hash:${s.symbol_hash.slice(0, 12)}]` : '';
                    output += `  • [${s.symbol_type}] ${s.symbol_name} (L${s.start_line}-L${s.end_line})${hashTag}\n`;
                }
            }

            output += `\n➡️ Outbound Imports (${graph.imports.length}):\n`;
            if (graph.imports.length === 0) {
                output += `  (none)\n`;
            } else {
                for (const imp of graph.imports) {
                    const syms = formatEdgeSymbols(imp.symbols);
                    output += `  • ${imp.relation}: ${imp.target_path}${syms}\n`;
                }
            }

            output += `\n⬅️ Inbound Dependents (${graph.dependents.length}):\n`;
            if (graph.dependents.length === 0) {
                output += `  (none)\n`;
            } else {
                for (const dep of graph.dependents) {
                    const syms = formatEdgeSymbols(dep.symbols);
                    output += `  • ${dep.source_path} (${dep.relation})${syms}\n`;
                }
            }

            return { content: [{ type: "text", text: output }] };

        } else {
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${rawName}`);
        }
    } catch (err) {
        if (err instanceof McpError || err?.name === 'McpError') throw err;
        console.error(`[krusch-git] Error executing ${rawName}:`, err?.message || err);
        return {
            content: [{ type: "text", text: `[Error] Failed executing ${rawName}: Internal error` }],
            isError: true
        };
    }
}

const server = new Server(
    { name: "krusch-git", version: "1.2.4" },
    { capabilities: { tools: {} } }
);

registerMcpHandlers(server, TOOLS, dispatchGitTool, {
    validateArgs: false,
    rethrowMcpError: true,
    serverName: 'krusch-git'
});

// ── Lifecycle ─────────────────────────────────────────────────────────────────
let shuttingDown = false;
const SHUTDOWN_TIMEOUT_MS = 5000;

async function shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS) {
    if (shuttingDown) return;
    shuttingDown = true;
    const effectiveTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : SHUTDOWN_TIMEOUT_MS;
    console.error('[krusch-git] Shutting down...');
    let timedOut = false;
    let timer;

    const closeAll = async () => {
        try {
            await server.close();
        } catch (closeErr) {
            console.error('[krusch-git] Error closing MCP server:', closeErr?.message || closeErr);
        }
        try {
            await pool.end();
        } catch (endErr) {
            console.error('[krusch-git] Error closing DB pool:', endErr?.message || endErr);
        }
    };

    try {
        await Promise.race([
            closeAll(),
            new Promise((resolve) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    console.error(`[krusch-git] Shutdown timed out after ${effectiveTimeout}ms; forcing exit.`);
                    resolve();
                }, effectiveTimeout);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    process.exit(timedOut ? 1 : 0);
}

async function main() {
    process.on('SIGINT', () => { void shutdown(); });
    process.on('SIGTERM', () => { void shutdown(); });
    await verifyDatabase();
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[krusch-git] MCP Server started on stdio.');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch(err => {
        console.error("[Fatal]", err);
        process.exit(1);
    });
}

export { server, TOOLS, dispatchGitTool, verifyDatabase, main, shutdown };


