/**
 * @module lib/treesitter-chunker
 * @description Sibling WebAssembly Tree-sitter CST chunker bridge for `krusch-git`.
 *
 * Preserves byte-for-byte SHA-256 benchmark immutability on `lib/ast-chunker.js`
 * (`benchmarks/g4-wave2`) while adding 10-language / 14-extension WASM CST extraction
 * (`.php`, `.java`, `.cs`, `.rb`, `.kt` + enriched `.js`/`.ts`/`.py`/`.go`/`.rs`)
 * via `@krusch/toolkit/treesitter` when available, gracefully falling back to
 * `extractSymbolsAndImports` from `lib/ast-chunker.js` (and retaining route/markdown extraction).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractSymbolsAndImports } from './ast-chunker.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, '..');
const MONOREPO_LIB_TREESITTER = path.resolve(PROJECT_ROOT, '..', '..', 'lib', 'treesitter.js');
const MONOREPO_DEADBOLT_ROOT = path.resolve(PROJECT_ROOT, '..', 'deadbolt');

const POLYGLOT_ONLY_EXTS = new Set(['.php', '.java', '.cs', '.rb', '.kt']);

let tsBridgeMod = null;
let initAttempted = false;

/**
 * Resolve `@krusch/toolkit/treesitter` via installed package or monorepo `lib/treesitter.js`,
 * keeping standalone `krusch-git` npm/CI installs 100% self-contained (`INV-LEGO-28A`).
 */
async function loadTreeSitterModule() {
    if (tsBridgeMod) return tsBridgeMod;
    try {
        tsBridgeMod = await import('@krusch/toolkit/treesitter');
        return tsBridgeMod;
    } catch {
        // Fall through to monorepo sibling check
    }
    if (fs.existsSync(MONOREPO_LIB_TREESITTER)) {
        try {
            tsBridgeMod = await import(pathToFileURL(MONOREPO_LIB_TREESITTER).href);
            return tsBridgeMod;
        } catch {
            tsBridgeMod = null;
        }
    }
    return null;
}

/**
 * Best-effort async preload of WASM grammars once per sync/server process.
 *
 * @param {{ wasmDir?: string, searchRoots?: string[] }} [options={}]
 * @returns {Promise<boolean>}
 */
export async function initKruschGitTreeSitter(options = {}) {
    const mod = await loadTreeSitterModule();
    if (!mod || typeof mod.initTreeSitterRuntime !== 'function') {
        initAttempted = true;
        return false;
    }
    if (mod.isTreeSitterReady()) {
        initAttempted = true;
        return true;
    }
    const defaultRoots = [PROJECT_ROOT];
    if (fs.existsSync(MONOREPO_DEADBOLT_ROOT)) {
        defaultRoots.push(MONOREPO_DEADBOLT_ROOT);
    }
    const extraRoots = Array.isArray(options.searchRoots) ? options.searchRoots : [];
    const res = await mod.initTreeSitterRuntime({
        ...(options.wasmDir ? { wasmDir: options.wasmDir } : {}),
        searchRoots: [...extraRoots, ...defaultRoots],
    });
    initAttempted = true;
    return Boolean(res?.ok && mod.isTreeSitterReady());
}

/**
 * Return whether the WASM CST runtime is currently active.
 *
 * @returns {boolean}
 */
export function isKruschGitTreeSitterActive() {
    return Boolean(tsBridgeMod?.isTreeSitterReady?.());
}

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);

function maskCommentsAndStringsPreserveLines(source) {
    const src = String(source || '');
    const out = [];
    let i = 0;
    const len = src.length;
    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
            out.push(' ', ' ');
            i += 2;
            while (i < len && src[i] !== '\n') {
                out.push(' ');
                i++;
            }
        } else if (ch === '/' && next === '*') {
            out.push(' ', ' ');
            i += 2;
            while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                out.push(src[i] === '\n' ? '\n' : ' ');
                i++;
            }
            if (i < len) {
                out.push(' ', ' ');
                i += 2;
            }
        } else if (ch === '`') {
            out.push('`');
            i++;
            while (i < len && src[i] !== '`') {
                if (src[i] === '\\' && i + 1 < len) {
                    out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
                    i += 2;
                } else {
                    out.push(src[i] === '\n' ? '\n' : ' ');
                    i++;
                }
            }
            if (i < len) {
                out.push('`');
                i++;
            }
        } else if (ch === "'" || ch === '"') {
            const quote = ch;
            out.push(quote);
            i++;
            while (i < len && src[i] !== quote) {
                if (src[i] === '\\' && i + 1 < len) {
                    out.push(src[i], src[i + 1]);
                    i += 2;
                } else {
                    out.push(src[i]);
                    i++;
                }
            }
            if (i < len) {
                out.push(quote);
                i++;
            }
        } else {
            out.push(ch);
            i++;
        }
    }
    return out.join('');
}

function normalizeSymbolList(raw) {
    if (Array.isArray(raw)) {
        return raw.map((s) => String(s ?? '').trim()).filter(Boolean);
    }
    if (typeof raw === 'string' && raw.trim()) {
        return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    return [];
}

/**
 * Extract combined ES imports (`import Def, { a, b as c } from 'mod'`, `import D,{x}from"m"`,
 * and `import Def, * as ns from 'mod'`) without modifying the SHA-pinned `lib/ast-chunker.js`.
 * Masks comments and template-literal bodies so fake imports inside strings are ignored.
 */
export function extractCombinedEsImports(content, filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (!JS_TS_EXTS.has(ext) || !content) return [];
    const cleaned = maskCommentsAndStringsPreserveLines(content);
    const out = [];
    const combinedRe = /(?:^|[\n;])[ \t]*import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*,\s*(?:\{([^}]*)\}|\*\s+as\s+([A-Za-z_$][\w$]*))\s*from\s*['"]([^'"\n]+)['"]/g;
    let m;
    while ((m = combinedRe.exec(cleaned)) !== null) {
        const syms = [m[1]];
        if (m[2]) {
            for (const part of m[2].split(',')) {
                const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
                if (name) syms.push(name);
            }
        }
        if (m[3]) syms.push(m[3]);
        out.push({
            sourcePath: filePath,
            targetPath: m[4],
            module: m[4],
            relation: 'imports',
            symbols: syms,
        });
    }
    return out;
}

/**
 * Merge import edges sharing the same `(targetPath, relation)` by unioning their symbol lists.
 */
export function mergeImportEdges(imports = []) {
    const byKey = new Map();
    const order = [];
    for (const imp of Array.isArray(imports) ? imports : []) {
        if (!imp || !imp.targetPath) continue;
        const relation = imp.relation || 'imports';
        const key = `${imp.targetPath}::${relation}`;
        const syms = normalizeSymbolList(imp.symbols);
        const existing = byKey.get(key);
        if (!existing) {
            const entry = {
                ...imp,
                relation,
                symbols: [...new Set(syms)],
            };
            byKey.set(key, entry);
            order.push(entry);
        } else {
            const seen = new Set(existing.symbols);
            for (const s of syms) {
                if (!seen.has(s)) {
                    seen.add(s);
                    existing.symbols.push(s);
                }
            }
        }
    }
    return order;
}

/**
 * Hybrid symbol & import extractor combining `ast-chunker.js` (Markdown headings, Express/FastAPI
 * routes, shell functions) with 10-language WebAssembly Tree-sitter CST symbols & imports when loaded.
 *
 * @param {string} content
 * @param {string} filePath
 * @returns {{ symbols: Array<object>, imports: Array<object> }}
 */
export function extractHybridSymbolsAndImports(content, filePath) {
    const baseline = extractSymbolsAndImports(content, filePath);
    const combinedImports = extractCombinedEsImports(content, filePath);
    if (!tsBridgeMod?.isTreeSitterReady?.()) {
        if (combinedImports.length === 0 && baseline.imports.length <= 1) {
            return baseline;
        }
        return {
            symbols: baseline.symbols,
            imports: mergeImportEdges([...baseline.imports, ...combinedImports]),
        };
    }

    const ext = path.extname(String(filePath || '')).toLowerCase();
    const tsExtracted = tsBridgeMod.extractTreeSitterSymbolsAndImports(content, filePath);
    if (!tsExtracted) {
        return {
            symbols: baseline.symbols,
            imports: mergeImportEdges([...baseline.imports, ...combinedImports]),
        };
    }

    // For languages not natively handled by ast-chunker (.php, .java, .cs, .rb, .kt), serve WASM CST directly.
    if (POLYGLOT_ONLY_EXTS.has(ext)) {
        return {
            symbols: tsExtracted.symbols,
            imports: mergeImportEdges(tsExtracted.imports),
        };
    }

    // For JS/TS/Py/Go/Rust, preserve baseline route/method formatting and merge any extra CST symbols/imports
    // that regex brace-matching missed (e.g. destructured/multiline declarations or dynamic imports).
    const mergedSymbols = [...baseline.symbols];
    const seenSymbolKeys = new Set(
        baseline.symbols.map((s) => `${s.name}:${s.startLine}`)
    );
    for (const sym of tsExtracted.symbols) {
        const bareKey = `${sym.name}:${sym.startLine}`;
        const hasSameLine = baseline.symbols.some(
            (b) => b.startLine === sym.startLine && (b.name === sym.name || b.name.endsWith(`.${sym.name}`))
        );
        if (!seenSymbolKeys.has(bareKey) && !hasSameLine) {
            seenSymbolKeys.add(bareKey);
            mergedSymbols.push(sym);
        }
    }

    const mergedImports = mergeImportEdges([
        ...baseline.imports,
        ...combinedImports,
        ...tsExtracted.imports,
    ]);

    return {
        symbols: mergedSymbols,
        imports: mergedImports,
    };
}

export { initAttempted };
