#!/usr/bin/env node

import fs from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import https from 'https';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
export const CONFIG_PATH = path.join(PROJECT_ROOT, 'config/external_docs.json');
export const CACHE_DIR = path.join(PROJECT_ROOT, 'knowledge-cache');
export const SYNC_SCRIPT = path.join(__dirname, 'sync_to_pg.js');

const MAX_CHUNK_CHARS = 25000; // Soft header split threshold
export const MAX_CHUNK_BYTES = 450 * 1024; // Hard byte ceiling <= 450 KiB
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const VALID_REPO_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export function validateDocRepoName(repoName) {
    const trimmed = String(repoName ?? '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || !VALID_REPO_NAME_RE.test(trimmed)) {
        throw new Error(`Invalid doc.name "${trimmed}": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."`);
    }
    return trimmed;
}

export async function fetchUrl(
    url,
    {
        maxRedirects = DEFAULT_MAX_REDIRECTS,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxBytes = DEFAULT_MAX_BYTES,
        redirectCount = 0,
        httpsGet = https.get
    } = {}
) {
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    } catch {
        throw new Error(`Invalid URL: ${url}`);
    }
    if (parsedUrl.protocol !== 'https:') {
        throw new Error(`Refusing non-HTTPS URL: ${parsedUrl.href}`);
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, val) => {
            if (settled) return;
            settled = true;
            fn(val);
        };

        const req = httpsGet(parsedUrl, { timeout: timeoutMs }, (res) => {
            const status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers.location) {
                res.resume();
                if (redirectCount >= maxRedirects) {
                    return done(reject, new Error(`Too many redirects (${redirectCount + 1}) fetching ${parsedUrl.href}`));
                }
                let nextUrl;
                try {
                    nextUrl = new URL(res.headers.location, parsedUrl.href).href;
                } catch {
                    return done(reject, new Error(`Invalid redirect location "${res.headers.location}" from ${parsedUrl.href}`));
                }
                return fetchUrl(nextUrl, {
                    maxRedirects,
                    timeoutMs,
                    maxBytes,
                    redirectCount: redirectCount + 1,
                    httpsGet
                }).then((val) => done(resolve, val), (err) => done(reject, err));
            }
            if (status !== 200) {
                res.resume();
                return done(reject, new Error(`Failed to fetch ${parsedUrl.href}: ${status}`));
            }

            const chunks = [];
            let totalBytes = 0;
            res.on('data', (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += buf.length;
                if (totalBytes > maxBytes) {
                    req.destroy();
                    res.destroy();
                    return done(reject, new Error(`Response exceeded max byte limit (${maxBytes}) for ${parsedUrl.href}`));
                }
                chunks.push(buf);
            });
            res.on('aborted', () => {
                done(reject, new Error(`Response aborted while fetching ${parsedUrl.href}`));
            });
            res.on('error', (err) => done(reject, err));
            res.on('end', () => {
                if (settled) return;
                done(resolve, Buffer.concat(chunks, totalBytes).toString('utf-8'));
            });
        });

        req.on('timeout', () => {
            req.destroy(new Error(`Request timed out after ${timeoutMs}ms for ${parsedUrl.href}`));
        });
        req.on('error', (err) => done(reject, err));
    });
}

function splitUtf8ByMaxBytes(text, maxBytes) {
    const pieces = [];
    let current = '';
    let currentBytes = 0;
    for (const ch of text) {
        const chBytes = Buffer.byteLength(ch, 'utf-8');
        if (currentBytes + chBytes > maxBytes && current.length > 0) {
            pieces.push(current);
            current = ch;
            currentBytes = chBytes;
        } else {
            current += ch;
            currentBytes += chBytes;
        }
    }
    if (current.length > 0) {
        pieces.push(current);
    }
    return pieces;
}

function pushBoundedText(chunks, text, maxBytes) {
    if (!text || text.trim().length === 0) return;
    if (Buffer.byteLength(text, 'utf-8') <= maxBytes) {
        chunks.push(text);
        return;
    }
    // Secondary split on paragraphs
    const paragraphs = text.split(/(\n\n+)/);
    let buf = '';
    let bufBytes = 0;
    for (const part of paragraphs) {
        const partBytes = Buffer.byteLength(part, 'utf-8');
        if (partBytes > maxBytes) {
            if (buf.trim().length > 0) {
                chunks.push(buf);
                buf = '';
                bufBytes = 0;
            }
            // Tertiary split on lines, then UTF-8 codepoint boundary
            const lines = part.split('\n');
            for (const line of lines) {
                const candidate = line + '\n';
                const candBytes = Buffer.byteLength(candidate, 'utf-8');
                if (candBytes > maxBytes) {
                    if (buf.trim().length > 0) {
                        chunks.push(buf);
                        buf = '';
                        bufBytes = 0;
                    }
                    for (const slice of splitUtf8ByMaxBytes(candidate, maxBytes)) {
                        if (slice.trim().length > 0) chunks.push(slice);
                    }
                } else if (bufBytes + candBytes > maxBytes) {
                    if (buf.trim().length > 0) chunks.push(buf);
                    buf = candidate;
                    bufBytes = candBytes;
                } else {
                    buf += candidate;
                    bufBytes += candBytes;
                }
            }
            continue;
        }
        if (bufBytes + partBytes > maxBytes) {
            if (buf.trim().length > 0) chunks.push(buf);
            buf = part;
            bufBytes = partBytes;
        } else {
            buf += part;
            bufBytes += partBytes;
        }
    }
    if (buf.trim().length > 0) {
        chunks.push(buf);
    }
}

export function chunkMarkdown(content, maxChunkBytes = MAX_CHUNK_BYTES) {
    if (typeof content !== 'string' || content.trim().length === 0) {
        return [];
    }
    const lines = content.split('\n');
    const chunks = [];
    let currentChunk = '';
    let currentBytes = 0;

    for (const line of lines) {
        const lineWithNl = line + '\n';
        const lineBytes = Buffer.byteLength(lineWithNl, 'utf-8');
        // Soft header split when chunk grows past MAX_CHUNK_CHARS
        if ((line.startsWith('## ') || line.startsWith('# ')) && currentChunk.length > MAX_CHUNK_CHARS) {
            pushBoundedText(chunks, currentChunk, maxChunkBytes);
            currentChunk = '';
            currentBytes = 0;
        }
        // Hard byte ceiling enforcement before appending
        if (currentBytes > 0 && currentBytes + lineBytes > maxChunkBytes) {
            pushBoundedText(chunks, currentChunk, maxChunkBytes);
            currentChunk = '';
            currentBytes = 0;
        }
        if (lineBytes > maxChunkBytes) {
            pushBoundedText(chunks, lineWithNl, maxChunkBytes);
            continue;
        }
        currentChunk += lineWithNl;
        currentBytes += lineBytes;
    }

    if (currentChunk.trim().length > 0) {
        pushBoundedText(chunks, currentChunk, maxChunkBytes);
    }
    return chunks;
}

export async function runSyncToPg(
    dirPath,
    {
        spawnImpl = spawn,
        syncScript = SYNC_SCRIPT,
        repoName = path.basename(path.resolve(dirPath)),
        env = process.env
    } = {}
) {
    const validatedRepoName = validateDocRepoName(repoName);
    const childEnv = { ...env, STORAGE_MODE: 'inline', REPO_NAME: validatedRepoName };
    return new Promise((resolve, reject) => {
        const child = spawnImpl(process.execPath, [syncScript, dirPath, `--repo-name=${validatedRepoName}`], {
            stdio: 'inherit',
            env: childEnv
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (code === 0) resolve();
            else reject(new Error(`sync_to_pg.js exited with code ${code} (signal=${signal || 'none'})`));
        });
    });
}

export async function resolveAndValidateCacheDir(cacheDir = CACHE_DIR) {
    let lst = null;
    try {
        lst = await fs.lstat(cacheDir);
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    if (lst) {
        if (lst.isSymbolicLink()) {
            throw new Error(`Symlink refused for cache root directory: ${cacheDir}`);
        }
        if (!lst.isDirectory()) {
            throw new Error(`Cache root path is not a directory: ${cacheDir}`);
        }
    } else {
        await fs.mkdir(cacheDir, { recursive: true });
        const createdStat = await fs.lstat(cacheDir);
        if (createdStat.isSymbolicLink()) {
            throw new Error(`Symlink refused for cache root directory: ${cacheDir}`);
        }
        if (!createdStat.isDirectory()) {
            throw new Error(`Cache root path is not a directory: ${cacheDir}`);
        }
    }
    return fs.realpath(cacheDir);
}

export async function removeCacheDirSafely(repoDir, realCacheDir) {
    let cacheStat;
    try {
        cacheStat = await fs.lstat(realCacheDir);
    } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
    }
    if (cacheStat.isSymbolicLink()) {
        throw new Error(`Symlink refused for cache root directory: ${realCacheDir}`);
    }
    const relToCache = path.relative(realCacheDir, repoDir);
    if (relToCache.startsWith('..') || path.isAbsolute(relToCache) || relToCache === '') {
        throw new Error(`Invalid repository cache directory: ${repoDir}`);
    }
    let lst;
    try {
        lst = await fs.lstat(repoDir);
    } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
    }
    if (lst.isSymbolicLink()) {
        throw new Error(`Symlink refused for repository cache directory: ${repoDir}`);
    }
    const realRepoDir = await fs.realpath(repoDir);
    const relReal = path.relative(realCacheDir, realRepoDir);
    if (relReal.startsWith('..') || path.isAbsolute(relReal) || relReal === '') {
        throw new Error(`Symlink escape detected for ${repoDir}`);
    }
    await fs.rm(realRepoDir, { recursive: true, force: true });
}

async function main() {
    console.log('Starting external documentation sync pipeline...');

    let configData;
    try {
        const fileContent = await fs.readFile(CONFIG_PATH, 'utf-8');
        configData = JSON.parse(fileContent);
    } catch (e) {
        console.error('Failed to read config/external_docs.json:', e.message);
        process.exit(1);
    }

    const realCacheDir = await resolveAndValidateCacheDir(CACHE_DIR);
    let succeeded = 0;
    let failed = 0;

    for (const doc of configData) {
        let safeDocName;
        try {
            safeDocName = validateDocRepoName(doc?.name);
        } catch (err) {
            console.error(`Skipping invalid doc.name: ${err.message}`);
            failed++;
            continue;
        }
        console.log(`\nFetching ${safeDocName} from ${doc.url}...`);
        try {
            const content = await fetchUrl(doc.url);
            console.log(`Fetched ${content.length} characters.`);

            const chunks = chunkMarkdown(content);
            console.log(`Split into ${chunks.length} chunks.`);
            if (chunks.length === 0) {
                throw new Error(`Fetched content for ${safeDocName} produced 0 non-empty chunks; aborting sync.`);
            }

            const repoDir = path.resolve(realCacheDir, safeDocName);
            await removeCacheDirSafely(repoDir, realCacheDir);
            await fs.mkdir(repoDir, { recursive: true });

            for (let i = 0; i < chunks.length; i++) {
                const chunkPath = path.join(repoDir, `part${i + 1}.md`);
                await fs.writeFile(chunkPath, chunks[i], 'utf-8');
            }

            console.log(`Starting sync for ${safeDocName}...`);
            await runSyncToPg(repoDir, { repoName: safeDocName });
            console.log(`Finished processing ${safeDocName}.`);
            succeeded++;
        } catch (e) {
            console.error(`Failed to process ${safeDocName}:`, e.message);
            failed++;
        }
    }

    if (failed > 0) {
        console.error(`\n⚠ External docs sync finished with errors (${succeeded} succeeded, ${failed} failed).`);
        process.exitCode = 1;
    } else {
        console.log(`\nAll ${succeeded} external docs synchronized successfully!`);
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch(err => {
        console.error('Pipeline failed:', err);
        process.exit(1);
    });
}
