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
    try {
        const res = await mod.initTreeSitterRuntime({
            ...(options.wasmDir ? { wasmDir: options.wasmDir } : {}),
            searchRoots: [...extraRoots, ...defaultRoots],
        });
        initAttempted = true;
        return Boolean(res?.ok && mod.isTreeSitterReady());
    } catch (err) {
        console.warn(`[treesitter-chunker] Optional Tree-sitter WASM initialization failed: ${err?.message || err}`);
        initAttempted = true;
        return false;
    }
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

function tokenizeJsForCombinedImports(source) {
    const src = String(source || '');
    const len = src.length;
    const tokens = [];
    // Stack tracks template-literal interpolation brace depth: each entry is remaining `{` count inside `${...}`
    const tplBraceStack = [];
    let i = 0;

    const isIdentStart = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
    const isIdentPart = (c) => isIdentStart(c) || (c >= '0' && c <= '9');
    const REGEX_PREV_KEYWORDS = new Set([
        'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield',
        'await', 'in', 'instanceof', 'of', 'new', 'else', 'do', 'export', 'default'
    ]);
    const REGEX_PREV_PUNCT = new Set([
        '(', '[', '{', '}', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>'
    ]);
    let lastSigToken = null;
    const emitToken = (tok) => {
        tokens.push(tok);
        if (tok.type !== 'newline') {
            lastSigToken = tok;
        }
    };
    const canStartRegex = () => {
        if (!lastSigToken) return true;
        if (lastSigToken.type === 'ident') {
            return REGEX_PREV_KEYWORDS.has(lastSigToken.value);
        }
        if (lastSigToken.type === 'punct') {
            return REGEX_PREV_PUNCT.has(lastSigToken.value);
        }
        return false;
    };

    const skipTemplateText = () => {
        while (i < len) {
            const c = src[i];
            if (c === '\\' && i + 1 < len) {
                i += 2;
                continue;
            }
            if (c === '`') {
                i++;
                emitToken({ type: 'string', value: '' });
                return;
            }
            if (c === '$' && src[i + 1] === '{') {
                i += 2;
                tplBraceStack.push(0);
                return;
            }
            if (c === '\n') {
                i++;
                emitToken({ type: 'newline', value: '\n' });
                continue;
            }
            i++;
        }
    };

    while (i < len) {
        const ch = src[i];
        const next = src[i + 1];

        if (ch === '\n' || ch === '\r') {
            i++;
            emitToken({ type: 'newline', value: '\n' });
            continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            i += 2;
            while (i < len && src[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') emitToken({ type: 'newline', value: '\n' });
                i++;
            }
            i += 2;
            continue;
        }
        if (ch === '/' && canStartRegex()) {
            i++;
            let inCharClass = false;
            while (i < len) {
                const rc = src[i];
                if (rc === '\\' && i + 1 < len) {
                    i += 2;
                    continue;
                }
                if (rc === '[') {
                    inCharClass = true;
                    i++;
                    continue;
                }
                if (rc === ']') {
                    inCharClass = false;
                    i++;
                    continue;
                }
                if (rc === '/' && !inCharClass) {
                    i++;
                    while (i < len && isIdentStart(src[i])) i++;
                    break;
                }
                if (rc === '\n') {
                    break;
                }
                i++;
            }
            emitToken({ type: 'regex', value: '' });
            continue;
        }
        if (ch === '`') {
            i++;
            skipTemplateText();
            continue;
        }
        if (ch === "'" || ch === '"') {
            const quote = ch;
            i++;
            let val = '';
            while (i < len && src[i] !== quote && src[i] !== '\n') {
                if (src[i] === '\\' && i + 1 < len) {
                    val += src[i + 1];
                    i += 2;
                } else {
                    val += src[i++];
                }
            }
            if (i < len && src[i] === quote) i++;
            emitToken({ type: 'string', value: val });
            continue;
        }
        if (ch === '{') {
            if (tplBraceStack.length > 0) {
                tplBraceStack[tplBraceStack.length - 1]++;
            }
            emitToken({ type: 'punct', value: '{' });
            i++;
            continue;
        }
        if (ch === '}') {
            if (tplBraceStack.length > 0) {
                if (tplBraceStack[tplBraceStack.length - 1] === 0) {
                    tplBraceStack.pop();
                    i++;
                    skipTemplateText();
                    continue;
                }
                tplBraceStack[tplBraceStack.length - 1]--;
            }
            emitToken({ type: 'punct', value: '}' });
            i++;
            continue;
        }
        if (isIdentStart(ch)) {
            const start = i;
            i++;
            while (i < len && isIdentPart(src[i])) i++;
            emitToken({ type: 'ident', value: src.slice(start, i) });
            continue;
        }
        emitToken({ type: 'punct', value: ch });
        i++;
    }
    return tokens;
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
 * `import D,*as ns from"m"`, and specifiers containing opposite quotes like `"it's"`)
 * without modifying the SHA-pinned `lib/ast-chunker.js`.
 * Tokenizes JS/TS with nested template-literal tracking so strings never forge imports.
 */
export function extractCombinedEsImports(content, filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (!JS_TS_EXTS.has(ext) || !content) return [];
    const tokens = tokenizeJsForCombinedImports(content);
    const out = [];
    const isBoundary = (tok) => !tok || tok.type === 'newline' || (tok.type === 'punct' && (tok.value === ';' || tok.value === '}' || tok.value === '{'));
    const nextNonNewline = (idx) => {
        let j = idx;
        while (j < tokens.length && tokens[j].type === 'newline') j++;
        return j;
    };

    for (let idx = 0; idx < tokens.length; idx++) {
        const tok = tokens[idx];
        if (tok.type !== 'ident' || tok.value !== 'import') continue;
        if (!isBoundary(tokens[idx - 1])) continue;

        let p = nextNonNewline(idx + 1);
        if (p < tokens.length && tokens[p].type === 'ident' && tokens[p].value === 'type') {
            p = nextNonNewline(p + 1);
        }
        if (p >= tokens.length || tokens[p].type !== 'ident') continue;
        const defaultName = tokens[p].value;
        p = nextNonNewline(p + 1);
        if (p >= tokens.length || tokens[p].type !== 'punct' || tokens[p].value !== ',') continue;
        p = nextNonNewline(p + 1);

        const syms = [defaultName];
        if (p < tokens.length && tokens[p].type === 'punct' && tokens[p].value === '{') {
            p = nextNonNewline(p + 1);
            let readingAlias = false;
            let expectName = true;
            while (p < tokens.length && !(tokens[p].type === 'punct' && tokens[p].value === '}')) {
                const cur = tokens[p];
                if (cur.type === 'punct' && cur.value === ',') {
                    readingAlias = false;
                    expectName = true;
                } else if (cur.type === 'ident') {
                    if (expectName && cur.value === 'type') {
                        // skip inline `type` modifier
                    } else if (cur.value === 'as') {
                        readingAlias = true;
                        expectName = false;
                    } else if (expectName && !readingAlias) {
                        syms.push(cur.value);
                        expectName = false;
                    }
                }
                p = nextNonNewline(p + 1);
            }
            if (p >= tokens.length || tokens[p].value !== '}') continue;
            p = nextNonNewline(p + 1);
        } else if (p < tokens.length && tokens[p].type === 'punct' && tokens[p].value === '*') {
            p = nextNonNewline(p + 1);
            if (p >= tokens.length || tokens[p].type !== 'ident' || tokens[p].value !== 'as') continue;
            p = nextNonNewline(p + 1);
            if (p >= tokens.length || tokens[p].type !== 'ident') continue;
            syms.push(tokens[p].value);
            p = nextNonNewline(p + 1);
        } else {
            continue;
        }

        if (p >= tokens.length || tokens[p].type !== 'ident' || tokens[p].value !== 'from') continue;
        p = nextNonNewline(p + 1);
        if (p >= tokens.length || tokens[p].type !== 'string') continue;
        const targetPath = tokens[p].value;
        if (targetPath) {
            out.push({
                sourcePath: filePath,
                targetPath,
                module: targetPath,
                relation: 'imports',
                symbols: syms,
            });
        }
        idx = p;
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
    let tsExtracted = null;
    try {
        tsExtracted = tsBridgeMod.extractTreeSitterSymbolsAndImports(content, filePath);
    } catch (err) {
        console.warn(`[treesitter-chunker] Tree-sitter extraction failed for ${filePath}: ${err?.message || err}`);
        return {
            symbols: baseline.symbols,
            imports: mergeImportEdges([...baseline.imports, ...combinedImports]),
        };
    }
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
