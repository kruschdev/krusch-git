import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';

let cachedCreateHydraDbClient = null;

const DEFAULT_HYDRA_BASE_URL = 'https://api.hydradb.com';
const HYDRA_TIMEOUT_MS = 30_000;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function validateHydraBaseUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || DEFAULT_HYDRA_BASE_URL));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new Error(`Invalid HydraDB baseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('HydraDB baseUrl must not contain credentials, query parameters, or fragments');
  }
  return parsed.href.replace(/\/+$/, '');
}

function normalizeSymbolNames(rawSymbols) {
  if (Array.isArray(rawSymbols)) {
    return rawSymbols.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  if (typeof rawSymbols === 'string' && rawSymbols.trim()) {
    return rawSymbols.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

async function fetchHydraJson(url, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), HYDRA_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const rawText = await res.text();
    let json = null;
    if (rawText.trim()) {
      try {
        json = JSON.parse(rawText);
      } catch (parseErr) {
        if (res.ok) {
          throw new Error(
            `HydraDB returned malformed JSON (HTTP ${res.status}): ${parseErr.message}`
          );
        }
        json = null;
      }
    } else if (res.ok) {
      throw new Error(
        `HydraDB returned malformed JSON: empty response body (HTTP ${res.status})`
      );
    }
    if (!res.ok || json?.success === false) {
      throw new Error(json?.error?.message || `HydraDB HTTP ${res.status}`);
    }
    return json?.data ?? json;
  } finally {
    clearTimeout(timeoutId);
  }
}

export function createStandaloneHydraFallbackClient({
  apiKey = '',
  baseUrl = DEFAULT_HYDRA_BASE_URL,
  database = 'krusch_git',
  collection = 'default',
} = {}) {
  const cleanKey = String(apiKey || '').trim();
  const cleanBase = validateHydraBaseUrl(baseUrl || DEFAULT_HYDRA_BASE_URL);
  return {
    isConfigured: () => cleanKey.length > 0,
    async ingestAppKnowledge(
      items,
      { database: db = database, collection: col = collection, upsert = true } = {}
    ) {
      const normalized = items.map((item, idx) => ({
        ...(item.id ? { id: String(item.id) } : {}),
        database: item.database || db,
        collection: item.collection || col,
        title: String(item.title || item.id || `knowledge-${idx + 1}`),
        type: String(item.type || 'document'),
        timestamp: item.timestamp || new Date().toISOString(),
        content: { text: String(item.content?.text ?? item.text ?? '').trim() },
        ...(item.metadata ? { metadata: item.metadata } : {}),
        ...(item.tenant_metadata ? { tenant_metadata: item.tenant_metadata } : {}),
        ...(item.additional_metadata ? { additional_metadata: item.additional_metadata } : {}),
        ...(item.relations ? { relations: item.relations } : {}),
      }));
      const form = new FormData();
      form.set('type', 'knowledge');
      form.set('database', db);
      if (col) form.set('collection', col);
      form.set('upsert', upsert ? 'true' : 'false');
      form.set('app_knowledge', JSON.stringify(normalized));
      return fetchHydraJson(`${cleanBase}/context/ingest`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cleanKey}`, 'API-Version': '2' },
        body: form,
      });
    },
    async queryContext({
      query,
      database: db = database,
      collection: col = collection,
      type = 'all',
      queryBy = 'hybrid',
      mode = 'fast',
      maxResults = 10,
      graphContext = true,
      queryForcefulRelations = true,
    } = {}) {
      const payload = {
        database: db,
        query: String(query || '').trim(),
        type,
        query_by: queryBy,
        mode,
        max_results: maxResults,
        graph_context: Boolean(graphContext),
        query_forceful_relations: Boolean(queryForcefulRelations),
        ...(col ? { collection: col } : {}),
      };
      return fetchHydraJson(`${cleanBase}/query`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cleanKey}`,
          'API-Version': '2',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    },
  };
}

async function loadHydraClientFactory() {
  if (cachedCreateHydraDbClient) return cachedCreateHydraDbClient;

  const siblingHydraUrl = new URL('../../../lib/hydradb.js', import.meta.url);
  if (existsSync(siblingHydraUrl)) {
    try {
      const mod = await import(siblingHydraUrl.href);
      if (typeof mod.createHydraDbClient === 'function') {
        cachedCreateHydraDbClient = mod.createHydraDbClient;
        return cachedCreateHydraDbClient;
      }
    } catch {
      // Fall through to @krusch/toolkit/hydradb
    }
  }

  try {
    const mod = await import('@krusch/toolkit/hydradb');
    if (typeof mod.createHydraDbClient === 'function') {
      cachedCreateHydraDbClient = mod.createHydraDbClient;
      return cachedCreateHydraDbClient;
    }
  } catch {
    // Use standalone native fetch fallback when toolkit is not installed
  }
  cachedCreateHydraDbClient = createStandaloneHydraFallbackClient;
  return cachedCreateHydraDbClient;
}

/**
 * Normalize repository identifier to a clean string.
 * @param {string|number|null|undefined} repoName
 * @returns {string}
 */
export function normalizeRepoCollection(repoName) {
  const raw = String(repoName ?? '').trim();
  if (!raw) return 'default';
  if (/^[a-zA-Z0-9._-]+$/.test(raw)) {
    return raw;
  }
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'repo';
  const hash8 = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${clean}__${hash8}`;
}

const RECOGNIZED_EXT_SET = new Set([
  '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.mts', '.cts', '.tsx',
  '.py', '.go', '.rs', '.java',
  '.c', '.h', '.cc', '.cpp', '.hpp',
  '.cs', '.php', '.rb', '.kt', '.kts',
  '.json', '.md', '.sql', '.yaml', '.yml', '.map',
]);

function hasExplicitExt(filePath) {
  const ext = path.posix.extname(path.posix.basename(String(filePath || ''))).toLowerCase();
  return RECOGNIZED_EXT_SET.has(ext);
}

const IMPORT_EXT_CANDIDATES = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py'];
const DIR_INDEX_CANDIDATES = [
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
];

function parseQualifiedDocId(rawId) {
  const str = String(rawId || '').trim();
  if (!str) return { repo: null, path: '' };
  const sepIdx = str.indexOf('::');
  if (sepIdx === -1) {
    return { repo: null, path: normalizePosixFilePath(str) };
  }
  return {
    repo: str.slice(0, sepIdx),
    path: normalizePosixFilePath(str.slice(sepIdx + 2)),
  };
}

function docIdMatchesImport(resolvedDocId, targetDocId) {
  if (!resolvedDocId || !targetDocId) return false;
  if (resolvedDocId === targetDocId) return true;
  const resolved = parseQualifiedDocId(resolvedDocId);
  const target = parseQualifiedDocId(targetDocId);
  if (resolved.repo !== null && target.repo !== null && resolved.repo !== target.repo) {
    return false;
  }
  if (!resolved.path || !target.path) return false;
  if (resolved.path === target.path) return true;
  if (hasExplicitExt(resolved.path)) {
    return false;
  }
  for (const ext of IMPORT_EXT_CANDIDATES) {
    if (target.path === `${resolved.path}${ext}`) return true;
  }
  for (const idxSuffix of DIR_INDEX_CANDIDATES) {
    if (target.path === `${resolved.path}${idxSuffix}`) return true;
  }
  return false;
}

/**
 * Normalize relative file path using POSIX slashes.
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePosixFilePath(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

/**
 * Deterministic HydraDB document ID for a repository file: `<repo>::<posixPath>`.
 * @param {string|number} repoName
 * @param {string} filePath
 * @returns {string}
 */
export function formatHydraCodeDocId(repoName, filePath) {
  const safeRepo = normalizeRepoCollection(repoName);
  const cleanPath = normalizePosixFilePath(filePath);
  return `${safeRepo}::${cleanPath}`;
}

/**
 * Resolve a relative or repo-local import target path against the importing file's directory
 * into a deterministic HydraDB document ID (`<repo>::<resolvedPosixPath>`).
 * Returns `null` for external bare npm/pip specifiers unless `includeExternal` is true.
 *
 * @param {string|number} repoName
 * @param {string} sourceFilePath
 * @param {string} importTargetPath
 * @param {object} [options]
 * @param {boolean} [options.includeExternal]
 * @returns {string|null}
 */
export function resolveImportTargetDocId(
  repoName,
  sourceFilePath,
  importTargetPath,
  { includeExternal = false, knownDocIds = null } = {}
) {
  const safeRepo = normalizeRepoCollection(repoName);
  const rawTarget = String(importTargetPath || '').trim().replace(/\\/g, '/');
  if (!rawTarget) return null;

  const cleanSource = normalizePosixFilePath(sourceFilePath);
  const sourceDir = path.posix.dirname(cleanSource);

  const finalize = (cleanJoined) => {
    if (!cleanJoined) return null;
    const baseDocId = `${safeRepo}::${cleanJoined}`;
    if (knownDocIds) {
      const knownSet = knownDocIds instanceof Set ? knownDocIds : new Set(knownDocIds);
      if (knownSet.has(baseDocId)) return baseDocId;
      if (!hasExplicitExt(cleanJoined)) {
        for (const ext of IMPORT_EXT_CANDIDATES) {
          const cand = `${safeRepo}::${cleanJoined}${ext}`;
          if (knownSet.has(cand)) return cand;
        }
        for (const idxSuffix of DIR_INDEX_CANDIDATES) {
          const cand = `${safeRepo}::${cleanJoined}${idxSuffix}`;
          if (knownSet.has(cand)) return cand;
        }
      }
    }
    return baseDocId;
  };

  if (rawTarget.startsWith('./') || rawTarget.startsWith('../')) {
    const joined =
      sourceDir && sourceDir !== '.'
        ? path.posix.normalize(`${sourceDir}/${rawTarget}`)
        : path.posix.normalize(rawTarget);
    if (!joined || joined === '.' || joined === '..' || joined.startsWith('../')) {
      return null;
    }
    const cleanJoined = joined.replace(/^\/+/, '').replace(/\/+$/, '');
    return finalize(cleanJoined);
  }

  if (rawTarget.startsWith('/')) {
    const normalizedAbs = path.posix.normalize(rawTarget).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalizedAbs || normalizedAbs === '.' || normalizedAbs === '..' || normalizedAbs.startsWith('../')) {
      return null;
    }
    return finalize(normalizedAbs);
  }

  if (includeExternal) {
    return `${safeRepo}::pkg:${rawTarget}`;
  }

  return null;
}

/**
 * Returns true when HydraDB code-graph sync/fallback is configured.
 * @param {object} [options]
 * @returns {boolean}
 */
export function isHydraGitEnabled(options = {}) {
  if (options.hydraClient && typeof options.hydraClient.isConfigured === 'function') {
    return Boolean(options.hydraClient.isConfigured());
  }
  const apiKey = String(options.apiKey || process.env.HYDRADB_API_KEY || '').trim();
  if (!apiKey) return false;
  if (options.requireSyncFlag === true) {
    return process.env.HYDRADB_GIT_SYNC === 'true';
  }
  return true;
}

/**
 * Instantiate a HydraDbClient configured for KruschGit AST & dependency graphs.
 * @param {object} [options]
 */
export async function getHydraGitClient(options = {}) {
  if (options.hydraClient) return options.hydraClient;
  const createClient = await loadHydraClientFactory();
  if (!createClient) return null;
  return createClient({
    apiKey: options.apiKey || process.env.HYDRADB_API_KEY || '',
    baseUrl: options.baseUrl || process.env.HYDRADB_BASE_URL || undefined,
    database:
      options.database ||
      process.env.HYDRADB_GIT_DATABASE ||
      process.env.HYDRADB_DATABASE ||
      'krusch_git',
    collection: normalizeRepoCollection(
      options.collection || options.repoName || process.env.HYDRADB_COLLECTION || 'default'
    ),
  });
}

/**
 * Synchronize a file's AST symbol spine, symbol declarations, and import dependency edges
 * into HydraDB (`app_knowledge`) with explicit `relations.ids` (`IMPORTS` edges).
 *
 * @param {object} params
 * @param {string|number} params.repoName
 * @param {string} params.relativePath
 * @param {string} [params.sha]
 * @param {string} [params.summary]
 * @param {string} [params.symbolSpine]
 * @param {Array<object>} [params.symbols]
 * @param {Array<object>} [params.imports]
 * @param {object} [params.hydraClient]
 */
export async function syncFileAstToHydraDb({
  repoName,
  relativePath,
  sha = '',
  summary = '',
  symbolSpine = '',
  symbols = [],
  imports = [],
  hydraClient = null,
  knownDocIds = null,
} = {}) {
  const client = await getHydraGitClient({ hydraClient, repoName });
  if (!client || !client.isConfigured()) {
    return { synced: false, reason: 'hydradb_not_configured' };
  }

  const safeRepo = normalizeRepoCollection(repoName);
  const cleanPath = normalizePosixFilePath(relativePath);
  const docId = formatHydraCodeDocId(safeRepo, cleanPath);

  const relationIds = [];
  const seenTargets = new Set();
  const normalizedImports = [];

  for (const imp of Array.isArray(imports) ? imports : []) {
    if (!imp || typeof imp !== 'object') continue;
    const targetPath = String(imp.targetPath || imp.target_path || '').trim();
    if (!targetPath) continue;
    const relation = String(imp.relation || 'IMPORTS').trim();
    const symList = normalizeSymbolNames(imp.symbols);
    normalizedImports.push({
      target_path: targetPath,
      relation,
      symbols: symList,
    });

    const targetDocId = resolveImportTargetDocId(safeRepo, cleanPath, targetPath, { knownDocIds });
    if (targetDocId && !seenTargets.has(targetDocId)) {
      seenTargets.add(targetDocId);
      relationIds.push(targetDocId);
    }
  }

  const compactSymbols = (Array.isArray(symbols) ? symbols : [])
    .slice(0, 60)
    .map((s) => ({
      symbol_name: String(s.name || s.symbol_name || '').trim(),
      symbol_type: String(s.type || s.symbol_type || 'symbol').trim(),
      start_line: Number(s.startLine ?? s.start_line ?? 1),
      end_line: Number(s.endLine ?? s.end_line ?? 1),
      signature: String(s.signature || '').trim(),
      symbol_hash: String(s.symbol_hash || s.symbolHash || '').trim(),
    }))
    .filter((s) => s.symbol_name);

  const symbolLines = compactSymbols.map(
    (s) =>
      `- [${s.symbol_type}] ${s.symbol_name} (L${s.start_line}-L${s.end_line})${
        s.signature ? `: ${s.signature}` : ''
      }`
  );
  const importLines = normalizedImports.map(
    (i) => `- ${i.relation} ${i.target_path}${i.symbols.length > 0 ? ` (${i.symbols.join(', ')})` : ''}`
  );

  const textSections = [
    `File: ${cleanPath} (Repo: ${safeRepo})`,
    summary ? `Summary: ${summary}` : '',
    symbolSpine ? `Symbol Spine: ${symbolSpine}` : '',
    symbolLines.length > 0 ? `AST Symbols:\n${symbolLines.join('\n')}` : '',
    importLines.length > 0 ? `Dependency Edges:\n${importLines.join('\n')}` : '',
  ].filter(Boolean);

  const metaFields = {
    repo: safeRepo,
    file_path: cleanPath,
    blob_id: String(sha || ''),
    symbol_spine: String(symbolSpine || ''),
    symbols_json: JSON.stringify(compactSymbols),
    imports_json: JSON.stringify(normalizedImports),
  };

  const knowledgeItem = {
    id: docId,
    title: `${safeRepo}/${cleanPath}`,
    text: textSections.join('\n\n'),
    metadata: metaFields,
    additional_metadata: metaFields,
    ...(relationIds.length > 0
      ? {
          relations: {
            ids: relationIds,
            properties: {
              edge_type: 'IMPORTS',
              source_path: cleanPath,
            },
          },
        }
      : {}),
  };

  const response = await client.ingestAppKnowledge([knowledgeItem], {
    collection: safeRepo,
  });

  const isAckValid = Boolean(
    response &&
    typeof response === 'object' &&
    response.success !== false &&
    response.accepted !== false &&
    (
      response.accepted === true ||
      response.ok === true ||
      response.status === 'ok' ||
      response.status === 'accepted' ||
      response.status === 'ingested' ||
      (Array.isArray(response.ids) && response.ids.length > 0) ||
      (typeof response.ingested === 'number' && response.ingested > 0) ||
      (typeof response.count === 'number' && response.count > 0)
    )
  );
  if (!isAckValid) {
    throw new Error(`HydraDB ingestion was not acknowledged for ${docId}`);
  }

  return {
    synced: true,
    docId,
    relationIds,
    symbolCount: compactSymbols.length,
    importCount: normalizedImports.length,
    response,
  };
}

function pickChunkMeta(chunk) {
  if (
    chunk?.additional_metadata &&
    typeof chunk.additional_metadata === 'object' &&
    !Array.isArray(chunk.additional_metadata) &&
    Object.keys(chunk.additional_metadata).length > 0
  ) {
    return chunk.additional_metadata;
  }
  if (chunk?.metadata && typeof chunk.metadata === 'object' && !Array.isArray(chunk.metadata)) {
    return chunk.metadata;
  }
  return {};
}

/**
 * Query HydraDB for code blobs + AST graph relations when PostgreSQL is unreachable on the road.
 *
 * @param {string} queryText
 * @param {number} [limit=5]
 * @param {string|number|null} [repoName=null]
 * @param {object} [options]
 * @returns {Promise<Array<object>>}
 */
export async function searchHydraCodeBlobs(
  queryText,
  limit = 5,
  repoName = null,
  options = {}
) {
  const cleanQuery = String(queryText || '').trim();
  if (!cleanQuery) return [];

  const client = await getHydraGitClient({
    hydraClient: options.hydraClient,
    repoName: repoName || undefined,
  });
  if (!client || !client.isConfigured()) return [];

  const safeLimit = Math.max(1, Math.min(Number(limit) || 5, 50));
  const collection =
    repoName !== null && repoName !== undefined && String(repoName).trim() !== ''
      ? normalizeRepoCollection(repoName)
      : undefined;

  // HydraDB v2 HydraQueryOptions.queryBy supports 'hybrid' | 'text' (lib/types/hydradb.d.ts:86).
  // Map 'keyword' -> 'text'; 'semantic' and 'hybrid' (and unspecified) -> 'hybrid'.
  const rawSearchType = String(options.search_type || 'hybrid').trim().toLowerCase();
  const queryBy = rawSearchType === 'keyword' ? 'text' : 'hybrid';

  const res = await client.queryContext({
    query: cleanQuery,
    collection,
    queryBy,
    mode: options.mode || 'fast',
    maxResults: safeLimit,
    graphContext: true,
    queryForcefulRelations: true,
  });

  const chunks = Array.isArray(res?.chunks) ? res.chunks : [];
  return chunks.slice(0, safeLimit).map((chunk, idx) => {
    const meta = pickChunkMeta(chunk);
    const sourceId = String(chunk.source_id || chunk.id || `hydra-${idx}`);
    const parsedPath =
      meta.file_path ||
      (sourceId.includes('::') ? sourceId.split('::').slice(1).join('::') : sourceId);
    const parsedRepo =
      meta.repo ||
      (sourceId.includes('::') ? sourceId.split('::')[0] : collection || 'default');

    return {
      id: meta.blob_id || sourceId,
      repository_id: typeof repoName === 'number' ? repoName : null,
      project: parsedRepo,
      summary: chunk.text || chunk.content || chunk.title || '',
      symbol_spine: meta.symbol_spine || null,
      storage_mode: 'hydradb',
      file_name: path.posix.basename(parsedPath),
      file_path: parsedPath,
      similarity: Number(chunk.score ?? Math.max(0.5, 0.95 - idx * 0.05)),
      hydra_graph_context: res.graph_context || null,
    };
  });
}

/**
 * Reconstruct a file's AST symbol and dependency graph (`{ filePath, repositoryId, symbols, imports, dependents }`)
 * from HydraDB when PostgreSQL is offline.
 *
 * @param {string} filePath
 * @param {string|number|null} repositoryId
 * @param {object} [options]
 */
export async function getHydraSymbolGraph(
  filePath,
  repositoryId = null,
  options = {}
) {
  const cleanFilePath = normalizePosixFilePath(filePath);
  if (!cleanFilePath) {
    return { filePath: '', repositoryId, symbols: [], imports: [], dependents: [] };
  }

  const repoName = options.repoName || repositoryId || 'default';
  const safeRepo = normalizeRepoCollection(repoName);
  const client = await getHydraGitClient({
    hydraClient: options.hydraClient,
    repoName: safeRepo,
  });
  if (!client || !client.isConfigured()) {
    return {
      filePath: cleanFilePath,
      repositoryId,
      symbols: [],
      imports: [],
      dependents: [],
    };
  }

  const docId = formatHydraCodeDocId(safeRepo, cleanFilePath);
  const res = await client.queryContext({
    query: `${cleanFilePath} ${docId}`,
    collection: safeRepo,
    mode: 'fast',
    maxResults: 10,
    graphContext: true,
    queryForcefulRelations: true,
  });

  let symbols = [];
  let imports = [];
  const dependents = [];
  const seenDependents = new Set();

  const chunks = Array.isArray(res?.chunks) ? res.chunks : [];
  const sameRepoChunks = [];
  const knownDocIds = new Set([docId]);

  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const meta = pickChunkMeta(chunk);
    const metaRepo = meta.repo !== undefined && meta.repo !== null ? String(meta.repo).trim() : '';
    if (metaRepo && normalizeRepoCollection(metaRepo) !== safeRepo) {
      continue;
    }
    const rawId = chunk.source_id || chunk.id || '';
    const parsedId = parseQualifiedDocId(rawId);
    if (parsedId.repo !== null && parsedId.repo !== safeRepo) {
      continue;
    }
    const chunkPath = normalizePosixFilePath(meta.file_path || parsedId.path);
    if (!chunkPath) continue;
    knownDocIds.add(formatHydraCodeDocId(safeRepo, chunkPath));
    sameRepoChunks.push({ meta, chunkPath });
  }

  // Pre-collect validated same-repository concrete relation targets from graph_context.chunk_relations
  // before resolving peer imports so partial chunk responses still honor file-before-directory precedence.
  const chunkRelations = Array.isArray(res?.graph_context?.chunk_relations)
    ? res.graph_context.chunk_relations
    : [];
  const validChunkRelations = [];
  for (const rel of chunkRelations) {
    if (!rel || typeof rel !== 'object') continue;
    const relMetaRepo =
      rel.metadata && typeof rel.metadata === 'object' && rel.metadata.repo !== undefined && rel.metadata.repo !== null
        ? String(rel.metadata.repo).trim()
        : '';
    if (relMetaRepo && normalizeRepoCollection(relMetaRepo) !== safeRepo) {
      continue;
    }

    const src = String(rel.source || rel.from || '').trim();
    const tgt = String(rel.target || rel.to || '').trim();
    const srcParsed = parseQualifiedDocId(src);
    const tgtParsed = parseQualifiedDocId(tgt);
    if (srcParsed.repo !== null && srcParsed.repo !== safeRepo) continue;
    if (tgtParsed.repo !== null && tgtParsed.repo !== safeRepo) continue;

    if (tgtParsed.repo === safeRepo && tgtParsed.path && hasExplicitExt(tgtParsed.path)) {
      knownDocIds.add(formatHydraCodeDocId(safeRepo, tgtParsed.path));
    }

    validChunkRelations.push({
      srcPath: srcParsed.path,
      tgtPath: tgtParsed.path,
      relation: String(rel.relation || rel.type || 'IMPORTS'),
    });
  }

  for (const { meta, chunkPath } of sameRepoChunks) {
    if (chunkPath === cleanFilePath) {
      if (symbols.length === 0 && typeof meta.symbols_json === 'string') {
        try {
          const parsed = JSON.parse(meta.symbols_json);
          symbols = Array.isArray(parsed) ? parsed : [];
        } catch {
          symbols = [];
        }
      }
      if (imports.length === 0 && typeof meta.imports_json === 'string') {
        try {
          const parsed = JSON.parse(meta.imports_json);
          imports = Array.isArray(parsed) ? parsed : [];
        } catch {
          imports = [];
        }
      }
    } else if (typeof meta.imports_json === 'string') {
      try {
        const peerImports = JSON.parse(meta.imports_json);
        for (const imp of Array.isArray(peerImports) ? peerImports : []) {
          if (!imp || typeof imp !== 'object') continue;
          const resolved = resolveImportTargetDocId(
            safeRepo,
            chunkPath,
            imp.target_path || imp.targetPath,
            { knownDocIds }
          );
          if (resolved && resolved === docId && !seenDependents.has(chunkPath)) {
            seenDependents.add(chunkPath);
            dependents.push({
              source_path: chunkPath,
              relation: imp.relation || 'IMPORTS',
              symbols: normalizeSymbolNames(imp.symbols),
            });
          }
        }
      } catch {
        // Ignore malformed peer imports_json
      }
    }
  }

  for (const { srcPath, tgtPath, relation } of validChunkRelations) {
    const resolvedTgtDocId = tgtPath
      ? resolveImportTargetDocId(safeRepo, '', `/${tgtPath}`, { knownDocIds })
      : null;

    if (
      resolvedTgtDocId &&
      resolvedTgtDocId === docId &&
      srcPath &&
      srcPath !== cleanFilePath &&
      !seenDependents.has(srcPath)
    ) {
      seenDependents.add(srcPath);
      dependents.push({
        source_path: srcPath,
        relation,
        symbols: [],
      });
    }
  }

  return {
    filePath: cleanFilePath,
    repositoryId,
    symbols,
    imports,
    dependents,
    storage_mode: 'hydradb',
  };
}
