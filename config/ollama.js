import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const DEFAULT_SUMMARY_MODEL = 'gemma4:e2b';
export const DEFAULT_TAG_MODEL = 'gemma4:e2b';
export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_SYSTEM_ONE_HOST = 'http://127.0.0.1:18080';
export const DEFAULT_SYSTEM_ONE_MODEL = 'vllm-d3:q4_k_m';
export const DEFAULT_SECOND_CHAIR_HOST = 'http://127.0.0.1:18081';
export const DEFAULT_SECOND_CHAIR_MODEL = 'qwen4-35b-a3b:arete-wave82';
const DEFAULT_CONCURRENCY = 2;

const RESOLVED_MODELS_PATH = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../configs/resolved_models.json'
);

function nonEmpty(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

export function parseEndpointList(rawValue, stripSuffix = null) {
    if (typeof rawValue !== 'string') return [];
    const out = [];
    const seen = new Set();
    for (const part of rawValue.split(',')) {
        let clean = part.trim().replace(/\/+$/, '');
        if (stripSuffix) {
            clean = clean.replace(stripSuffix, '').replace(/\/+$/, '');
        }
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            out.push(clean);
        }
    }
    return out;
}

export function selectPreferredEndpoint(rawValue, stripSuffix = null) {
    const candidates = parseEndpointList(rawValue, stripSuffix);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const rank = (urlStr) => {
        let host = '';
        try {
            host = new URL(urlStr).hostname.toLowerCase();
        } catch {
            return 99;
        }
        if (host.startsWith('10.10.10.')) return 0;
        if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return 1;
        if (host.startsWith('192.168.') || host.startsWith('10.')) return 2;
        if (host.startsWith('100.')) return 3;
        return 4;
    };
    const ranked = [...candidates].sort((a, b) => rank(a) - rank(b));
    return ranked[0];
}

function readResolvedModelsConfig(useResolvedFile = true) {
    if (!useResolvedFile) return null;
    try {
        if (fs.existsSync(RESOLVED_MODELS_PATH)) {
            return JSON.parse(fs.readFileSync(RESOLVED_MODELS_PATH, 'utf8'));
        }
    } catch (err) {
        console.warn(`[Config] Optional resolved_models.json read failed: ${err.message}`);
    }
    return null;
}

function toFiniteNumber(val) {
    if (typeof val !== 'number' && typeof val !== 'string') return NaN;
    if (typeof val === 'string' && val.trim() === '') return NaN;
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
}

function clampProb(raw, fallback) {
    const num = toFiniteNumber(raw);
    if (!Number.isFinite(num)) return fallback;
    return Math.max(0, Math.min(1, num));
}

function normalizeModelName(name) {
    return String(name || '').trim().toLowerCase().replace(/:latest$/, '');
}

export function loadResolvedFastCodingModel({ useResolvedFile = true } = {}) {
    const resolved = readResolvedModelsConfig(useResolvedFile);
    return nonEmpty(resolved?.mappings?.fast_coding_model);
}

export function loadResolvedChairEndpoints({ useResolvedFile = true } = {}) {
    const resolved = readResolvedModelsConfig(useResolvedFile);
    if (resolved?.chair_endpoints && typeof resolved.chair_endpoints === 'object' && !Array.isArray(resolved.chair_endpoints)) {
        return resolved.chair_endpoints;
    }
    return null;
}

export function resolveSummaryModel(env = process.env, { useResolvedFile = true } = {}) {
    return nonEmpty(env.OLLAMA_SUMMARY_MODEL) || loadResolvedFastCodingModel({ useResolvedFile }) || DEFAULT_SUMMARY_MODEL;
}

export function resolveTagModel(env = process.env, { useResolvedFile = true } = {}) {
    return (
        nonEmpty(env.TAG_MODEL) ||
        nonEmpty(env.OLLAMA_SUMMARY_MODEL) ||
        loadResolvedFastCodingModel({ useResolvedFile }) ||
        DEFAULT_TAG_MODEL
    );
}

export function resolveTagHost(env = process.env) {
    return (
        selectPreferredEndpoint(env.TAG_OLLAMA_HOST) ||
        selectPreferredEndpoint(env.OLLAMA_SUMMARY_HOST) ||
        selectPreferredEndpoint(env.OLLAMA_URL) ||
        DEFAULT_OLLAMA_HOST
    );
}

export function resolveSystemOneConfig(env = process.env, { useResolvedFile = true } = {}) {
    const chairs = loadResolvedChairEndpoints({ useResolvedFile });
    const rawEndpoint =
        nonEmpty(env.TAG_SYSTEM_ONE_URL) ||
        nonEmpty(env.SYSTEM_ONE_URL) ||
        nonEmpty(chairs?.first_chair) ||
        DEFAULT_SYSTEM_ONE_HOST;
    const endpoints = parseEndpointList(rawEndpoint, /\/v1\/systemone$/);
    const endpoint = selectPreferredEndpoint(rawEndpoint, /\/v1\/systemone$/) || DEFAULT_SYSTEM_ONE_HOST;
    const model = nonEmpty(env.TAG_SYSTEM_ONE_MODEL) || nonEmpty(env.SYSTEM_ONE_MODEL) || DEFAULT_SYSTEM_ONE_MODEL;

    const rawMode = String(env.TAG_VERIFY_SYSTEM_ONE ?? 'auto').trim().toLowerCase();
    let mode = 'auto';
    if (rawMode === 'false' || rawMode === '0' || rawMode === 'off' || rawMode === 'no') {
        mode = 'off';
    } else if (rawMode === 'true' || rawMode === '1' || rawMode === 'strict' || rawMode === 'yes') {
        mode = 'strict';
    }

    return {
        endpoint,
        endpoints,
        model,
        mode,
        minApproveProb: clampProb(env.TAG_SYSTEM_ONE_MIN_APPROVE, 0.60),
        minGroundedProb: clampProb(env.TAG_SYSTEM_ONE_MIN_GROUNDED, 0.50)
    };
}

export function resolveSecondChairConfig(env = process.env, { useResolvedFile = true } = {}) {
    const chairs = loadResolvedChairEndpoints({ useResolvedFile });
    const rawEndpoint =
        nonEmpty(env.TAG_SECOND_CHAIR_URL) ||
        nonEmpty(env.SECOND_CHAIR_URL) ||
        nonEmpty(env.LLAMA_SECOND_CHAIR_URL) ||
        nonEmpty(chairs?.second_chair) ||
        DEFAULT_SECOND_CHAIR_HOST;
    const endpoints = parseEndpointList(rawEndpoint, /\/v1\/chat\/completions$/);
    const endpoint = selectPreferredEndpoint(rawEndpoint, /\/v1\/chat\/completions$/) || DEFAULT_SECOND_CHAIR_HOST;
    const model = nonEmpty(env.TAG_SECOND_CHAIR_MODEL) || nonEmpty(env.SECOND_CHAIR_MODEL) || DEFAULT_SECOND_CHAIR_MODEL;

    const rawMode = String(env.TAG_VERIFY_SECOND_CHAIR ?? 'auto').trim().toLowerCase();
    const mode = (rawMode === 'false' || rawMode === '0' || rawMode === 'off' || rawMode === 'no')
        ? 'off'
        : 'auto';

    return {
        endpoint,
        endpoints,
        model,
        mode,
        minGroundedProb: clampProb(env.TAG_SYSTEM_ONE_MIN_GROUNDED, 0.50)
    };
}

export async function isLlamaServerIdle(endpoint, { fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
    const baseEndpoint = String(endpoint || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/v1\/chat\/completions$/, '')
        .replace(/\/v1\/systemone$/, '');
    if (!baseEndpoint) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(`${baseEndpoint}/slots`, { signal: controller.signal });
        if (!resp.ok) return false;
        const slots = await resp.json();
        if (!Array.isArray(slots) || slots.length === 0) return false;
        return slots.some(slot => slot && typeof slot === 'object' && slot.is_processing === false);
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

export function extractCodeWindow(content, maxChars = 2500) {
    const str = String(content || '');
    const limit = Math.max(0, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 2500);
    if (limit === 0) return '';
    if (str.length <= limit) return str;
    const headChars = Math.floor(limit * 0.8);
    const tailChars = limit - headChars;
    return `${str.slice(0, headChars)}\n...\n${str.slice(str.length - tailChars)}`;
}

function buildCandidateState({ fileName, content, summary, tags = [], maxChars = 2500 }) {
    const tagsSection = Array.isArray(tags) && tags.length > 0 ? `\nTags: ${JSON.stringify(tags)}` : '';
    return `File: ${fileName}\n\nSource Code:\n${extractCodeWindow(content, maxChars)}\n\nCandidate Metadata:\nSummary: ${summary}${tagsSection}`;
}

export async function probeOllamaModel(host, model, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
    const baseHost = String(host || '').trim().replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(`${baseHost}/api/tags`, { signal: controller.signal });
        if (!resp.ok) {
            return { reachable: false, hasModel: false, error: `HTTP ${resp.status}` };
        }
        const data = await resp.json();
        const models = Array.isArray(data?.models)
            ? data.models.map(m => String(m?.name || m?.model || '').trim()).filter(Boolean)
            : [];
        const targetRaw = String(model || '').trim().toLowerCase();
        const targetNorm = normalizeModelName(model);
        const hasModel = models.some(name => {
            const lower = name.toLowerCase();
            return lower === targetRaw || lower === `${targetNorm}:latest` || normalizeModelName(name) === targetNorm;
        });
        return { reachable: true, hasModel, models };
    } catch (err) {
        return { reachable: false, hasModel: false, error: err.message };
    } finally {
        clearTimeout(timer);
    }
}

export async function probeSystemOne(endpoint, model, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
    const baseEndpoint = String(endpoint || '').trim().replace(/\/+$/, '').replace(/\/v1\/systemone$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(`${baseEndpoint}/v1/models`, { signal: controller.signal });
        if (!resp.ok) {
            return { reachable: false, hasModel: false, error: `HTTP ${resp.status}` };
        }
        const data = await resp.json();
        const list = [];
        if (Array.isArray(data?.data)) {
            for (const item of data.data) {
                const id = String(item?.id || item?.name || '').trim();
                if (id) list.push(id);
            }
        }
        if (Array.isArray(data?.models)) {
            for (const item of data.models) {
                const name = String(item?.name || item?.model || item?.id || '').trim();
                if (name && !list.includes(name)) list.push(name);
            }
        }
        const targetRaw = String(model || '').trim().toLowerCase();
        const targetNorm = normalizeModelName(model);
        const hasModel = list.some(name => {
            const lower = name.toLowerCase();
            return lower === targetRaw || normalizeModelName(name) === targetNorm;
        });
        return { reachable: true, hasModel, models: list };
    } catch (err) {
        return { reachable: false, hasModel: false, error: err.message };
    } finally {
        clearTimeout(timer);
    }
}

export async function verifyTagCandidateWithSystemOne({
    content,
    fileName,
    summary,
    tags = [],
    maxChars = 2500,
    endpoint,
    model = DEFAULT_SYSTEM_ONE_MODEL,
    minApproveProb = 0.60,
    minGroundedProb = 0.50,
    timeoutMs = 30_000,
    fetchImpl = globalThis.fetch
} = {}) {
    const baseEndpoint = (nonEmpty(endpoint) || DEFAULT_SYSTEM_ONE_HOST)
        .replace(/\/+$/, '')
        .replace(/\/v1\/systemone$/, '');
    const url = `${baseEndpoint}/v1/systemone`;
    const state = buildCandidateState({ fileName, content, summary, tags, maxChars });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                state,
                questions: {
                    verdict: {
                        type: 'choice',
                        instructions: 'Evaluate whether the candidate summary and tags accurately, specifically, and faithfully describe the source code without hallucinations, unsupported claims, or generic filler.',
                        criteria: {
                            approve: 'Accurate, specific summary and relevant lowercase technical tags directly supported by the source code',
                            deny: 'Hallucinated behavior, unsupported claims, wrong technologies, generic filler (e.g. This file contains code), or irrelevant tags'
                        }
                    }
                }
            }),
            signal: controller.signal
        });

        if (!resp.ok) {
            const errText = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'systemone_error',
                isOperationalError: true,
                error: `HTTP ${resp.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
                verifierChair: 'first_chair'
            };
        }

        const data = await resp.json();
        const verdict = data?.answers?.verdict;
        if (!verdict || typeof verdict !== 'object') {
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'invalid_systemone_response',
                isOperationalError: true,
                verifierChair: 'first_chair'
            };
        }

        const choice = verdict.choice === 'approve' || verdict.choice === 'deny' ? verdict.choice : null;
        const approveProb = toFiniteNumber(verdict.probabilities?.approve);
        const denyProb = toFiniteNumber(verdict.probabilities?.deny);
        const rawGrounded = data?.answers?.is_grounded?.noul;
        const hasExplicitGrounded = rawGrounded !== undefined && rawGrounded !== null && Number.isFinite(toFiniteNumber(rawGrounded));
        const groundedProb = hasExplicitGrounded
            ? toFiniteNumber(rawGrounded)
            : (Number.isFinite(approveProb) ? approveProb : 0);

        if (!choice) {
            return {
                approved: false,
                choice: 'deny',
                approveProb: Number.isFinite(approveProb) ? approveProb : 0,
                denyProb: Number.isFinite(denyProb) ? denyProb : 0,
                groundedProb: Number.isFinite(groundedProb) ? groundedProb : 0,
                reason: 'invalid_systemone_response',
                isOperationalError: true,
                verifierChair: 'first_chair'
            };
        }

        let reason = 'approved';
        if (choice !== 'approve') {
            reason = 'classifier_denied';
        } else if (!Number.isFinite(approveProb) || approveProb < minApproveProb) {
            reason = 'low_approve_prob';
        } else if (hasExplicitGrounded && groundedProb < minGroundedProb) {
            reason = 'low_grounded_prob';
        }

        return {
            approved: reason === 'approved',
            choice,
            approveProb: Number.isFinite(approveProb) ? approveProb : 0,
            denyProb: Number.isFinite(denyProb) ? denyProb : 0,
            groundedProb: Number.isFinite(groundedProb) ? groundedProb : 0,
            reason,
            verifierChair: 'first_chair'
        };
    } catch (err) {
        return {
            approved: false,
            choice: 'deny',
            approveProb: 0,
            denyProb: 0,
            groundedProb: 0,
            reason: 'systemone_error',
            isOperationalError: true,
            error: err.message,
            verifierChair: 'first_chair'
        };
    } finally {
        clearTimeout(timer);
    }
}

export function extractFirstJsonObject(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/^```json?\s*/i, '').replace(/\s*```$/i, '').trim();
    if (!cleaned) return null;
    try {
        const direct = JSON.parse(cleaned);
        if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
            return direct;
        }
    } catch (directErr) {
        // Fall through to balanced-brace scanner for preamble/postscript responses
        if (!(directErr instanceof SyntaxError)) throw directErr;
    }

    let inString = false;
    let escapeNext = false;
    let depth = 0;
    let startIdx = -1;
    for (let i = 0; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (escapeNext) {
            escapeNext = false;
            continue;
        }
        if (inString) {
            if (ch === '\\') escapeNext = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) startIdx = i;
            depth++;
        } else if (ch === '}' && depth > 0) {
            depth--;
            if (depth === 0 && startIdx >= 0) {
                const candidate = cleaned.slice(startIdx, i + 1);
                try {
                    const parsed = JSON.parse(candidate);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        return parsed;
                    }
                } catch (candidateErr) {
                    if (!(candidateErr instanceof SyntaxError)) throw candidateErr;
                }
                startIdx = -1;
            }
        }
    }
    return null;
}

export async function verifyTagCandidateWithSecondChair({
    content,
    fileName,
    summary,
    tags = [],
    maxChars = 2500,
    endpoint,
    model = DEFAULT_SECOND_CHAIR_MODEL,
    minGroundedProb = 0.50,
    timeoutMs = 30_000,
    fetchImpl = globalThis.fetch
} = {}) {
    const baseEndpoint = (nonEmpty(endpoint) || DEFAULT_SECOND_CHAIR_HOST)
        .replace(/\/+$/, '')
        .replace(/\/v1\/chat\/completions$/, '');
    const url = `${baseEndpoint}/v1/chat/completions`;
    const userState = buildCandidateState({ fileName, content, summary, tags, maxChars });
    const systemPrompt = 'You are a strict code-metadata verifier. Evaluate whether the candidate summary and tags accurately, specifically, and faithfully describe the source code without hallucinations or generic filler (such as "This file contains code"). Reply ONLY with compact JSON: {"verdict":"approve"|"deny","grounded":0.0-1.0}';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                temperature: 0,
                max_tokens: 384,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userState }
                ]
            }),
            signal: controller.signal
        });

        if (!resp.ok) {
            const errText = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'second_chair_error',
                isOperationalError: true,
                error: `HTTP ${resp.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
                verifierChair: 'second_chair'
            };
        }

        const data = await resp.json();
        const raw = typeof data?.choices?.[0]?.message?.content === 'string'
            ? data.choices[0].message.content.trim()
            : '';
        if (!raw) {
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'second_chair_error',
                isOperationalError: true,
                error: 'Empty response content',
                verifierChair: 'second_chair'
            };
        }

        const parsed = extractFirstJsonObject(raw);
        if (!parsed) {
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'second_chair_error',
                isOperationalError: true,
                error: 'Invalid verifier JSON payload',
                verifierChair: 'second_chair'
            };
        }
        const verdict = parsed?.verdict === 'approve' || parsed?.verdict === 'deny' ? parsed.verdict : null;
        const grounded = toFiniteNumber(parsed?.grounded);

        if (!verdict || !Number.isFinite(grounded) || grounded < 0 || grounded > 1) {
            return {
                approved: false,
                choice: 'deny',
                approveProb: 0,
                denyProb: 0,
                groundedProb: 0,
                reason: 'second_chair_error',
                isOperationalError: true,
                error: 'Invalid verifier JSON payload',
                verifierChair: 'second_chair'
            };
        }

        let reason = 'approved';
        if (verdict !== 'approve') {
            reason = 'classifier_denied';
        } else if (grounded < minGroundedProb) {
            reason = 'low_grounded_prob';
        }

        return {
            approved: reason === 'approved',
            choice: verdict,
            approveProb: verdict === 'approve' ? grounded : 0,
            denyProb: verdict === 'deny' ? 1 : 0,
            groundedProb: grounded,
            reason,
            verifierChair: 'second_chair'
        };
    } catch (err) {
        return {
            approved: false,
            choice: 'deny',
            approveProb: 0,
            denyProb: 0,
            groundedProb: 0,
            reason: 'second_chair_error',
            isOperationalError: true,
            error: err.message,
            verifierChair: 'second_chair'
        };
    } finally {
        clearTimeout(timer);
    }
}

async function generateTagsWithSecondChairDetailed({
    content,
    fileName,
    systemPrompt,
    endpoint = DEFAULT_SECOND_CHAIR_HOST,
    model = DEFAULT_SECOND_CHAIR_MODEL,
    maxChars = 2500,
    maxTags = 8,
    maxTokens = 768,
    timeoutMs = 45_000,
    fetchImpl = globalThis.fetch
} = {}) {
    const baseEndpoint = (nonEmpty(endpoint) || DEFAULT_SECOND_CHAIR_HOST)
        .replace(/\/+$/, '')
        .replace(/\/v1\/chat\/completions$/, '');
    const url = `${baseEndpoint}/v1/chat/completions`;
    const sys = systemPrompt || 'You are a precise code librarian. Output ONLY valid JSON {"summary":"<1 concise specific sentence max 140 chars>","tags":["tag1","tag2","tag3","tag4"]}. Only cite APIs, exports, tools, or plugins explicitly visible in the code.';
    const userPrompt = `File: ${fileName}\n\n${extractCodeWindow(content, maxChars)}\n\nNote: A fast-tier summary was rejected as generic or ungrounded. Cite specific functions, exports, modules, plugins, or ports explicitly visible in the code.`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                temperature: 0.1,
                max_tokens: maxTokens,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: sys },
                    { role: 'user', content: userPrompt }
                ]
            }),
            signal: controller.signal
        });
        if (!resp.ok) {
            return { result: null, transportError: true };
        }
        const data = await resp.json();
        const raw = typeof data?.choices?.[0]?.message?.content === 'string'
            ? data.choices[0].message.content
            : '';
        const parsed = parseTagJson(raw, maxTags);
        return { result: parsed, transportError: false };
    } catch (err) {
        console.warn(`[Q4 Escalate] Failed for ${fileName}: ${err.message}`);
        return { result: null, transportError: !(err instanceof SyntaxError) };
    } finally {
        clearTimeout(timer);
    }
}

export async function generateTagsWithSecondChair(options = {}) {
    const detailed = await generateTagsWithSecondChairDetailed(options);
    return detailed.result;
}

export function createChairVerifierPool({
    systemOne = null,
    secondChair = null,
    cooldownMs = 30_000,
    yieldBackoffMs = 2_000,
    fetchImpl = globalThis.fetch
} = {}) {
    const sysEnabled = Boolean(systemOne?.enabled);
    const q4Enabled = Boolean(secondChair?.enabled);
    let q4InFlight = false;
    let d3InFlight = false;
    let q4EscalatorsWaiting = 0;
    let q4CooldownUntil = 0;
    let q4YieldUntil = 0;
    const waiters = [];
    const counters = {
        firstChair: 0,
        secondChair: 0,
        secondChairYielded: 0,
        secondChairFallbacks: 0,
        secondChairEscalations: 0,
        secondChairRescues: 0
    };

    const wakeAllWaiters = () => {
        for (const wake of waiters.splice(0)) {
            wake();
        }
    };

    const waitForSlot = (fallbackMs = null) => new Promise((resolve) => {
        let timer = null;
        const done = () => {
            if (timer) clearTimeout(timer);
            const idx = waiters.indexOf(done);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
        };
        waiters.push(done);
        if (fallbackMs !== null && Number.isFinite(fallbackMs) && fallbackMs > 0) {
            timer = setTimeout(done, fallbackMs);
        }
    });

    const nextQ4DeadlineMs = (now) => {
        const deadlines = [];
        if (q4YieldUntil > now) deadlines.push(q4YieldUntil - now);
        if (q4CooldownUntil > now) deadlines.push(q4CooldownUntil - now);
        return deadlines.length > 0 ? Math.max(25, Math.min(...deadlines)) : null;
    };

    return {
        enabled: sysEnabled || q4Enabled,
        stats() {
            return { ...counters };
        },
        recordRescue() {
            counters.secondChairRescues++;
        },
        async escalateWithSecondChair({
            content,
            fileName,
            systemPrompt,
            maxChars = 2500,
            maxTags = 8,
            timeoutMs = 45_000
        } = {}) {
            if (!q4Enabled || !sysEnabled) return null;
            if (Date.now() < q4CooldownUntil || Date.now() < q4YieldUntil) return null;
            const deadline = Date.now() + 5_000;
            if (q4InFlight) {
                q4EscalatorsWaiting++;
                try {
                    while (q4InFlight) {
                        const now = Date.now();
                        if (now < q4CooldownUntil || now < q4YieldUntil || now >= deadline) {
                            return null;
                        }
                        await waitForSlot(Math.max(25, deadline - now));
                    }
                } finally {
                    q4EscalatorsWaiting--;
                }
                if (Date.now() < q4CooldownUntil || Date.now() < q4YieldUntil) return null;
            }
            q4InFlight = true;
            try {
                const idle = await isLlamaServerIdle(secondChair.endpoint, { fetchImpl });
                if (!idle) {
                    counters.secondChairYielded++;
                    q4YieldUntil = Date.now() + yieldBackoffMs;
                    return null;
                }
                const { result: escalated, transportError } = await generateTagsWithSecondChairDetailed({
                    content,
                    fileName,
                    systemPrompt,
                    endpoint: secondChair.endpoint,
                    model: secondChair.model,
                    maxChars,
                    maxTags,
                    timeoutMs,
                    fetchImpl
                });
                if (escalated) {
                    counters.secondChairEscalations++;
                    return escalated;
                }
                if (transportError) {
                    q4CooldownUntil = Date.now() + cooldownMs;
                    counters.secondChairFallbacks++;
                }
                return null;
            } finally {
                q4InFlight = false;
                wakeAllWaiters();
            }
        },
        async verify(candidate, options = {}) {
            if (!sysEnabled && !q4Enabled) {
                return {
                    approved: false,
                    choice: 'deny',
                    approveProb: 0,
                    denyProb: 0,
                    groundedProb: 0,
                    reason: 'verifier_disabled',
                    isOperationalError: true,
                    verifierChair: null
                };
            }
            const forceFirstChair = Boolean(options?.forceFirstChair) && sysEnabled;
            let triedQ4 = false;
            while (true) {
                const now = Date.now();
                const q4Eligible = !forceFirstChair && q4Enabled && !triedQ4 && !q4InFlight && q4EscalatorsWaiting === 0 && now >= q4CooldownUntil && now >= q4YieldUntil;
                if (q4Eligible) {
                    triedQ4 = true;
                    q4InFlight = true;
                    let retryWithOtherChair = false;
                    try {
                        const idle = await isLlamaServerIdle(secondChair.endpoint, { fetchImpl });
                        if (idle) {
                            const res = await verifyTagCandidateWithSecondChair({
                                ...candidate,
                                endpoint: secondChair.endpoint,
                                model: secondChair.model,
                                minGroundedProb: secondChair.minGroundedProb,
                                timeoutMs: candidate.timeoutMs,
                                fetchImpl
                            });
                            if (res.reason !== 'second_chair_error') {
                                counters.secondChair++;
                                return res;
                            }
                            q4CooldownUntil = Date.now() + cooldownMs;
                            counters.secondChairFallbacks++;
                            if (!sysEnabled) {
                                return res;
                            }
                            retryWithOtherChair = true;
                        } else {
                            counters.secondChairYielded++;
                            q4YieldUntil = Date.now() + yieldBackoffMs;
                            if (!sysEnabled) {
                                return {
                                    approved: false,
                                    choice: 'deny',
                                    approveProb: 0,
                                    denyProb: 0,
                                    groundedProb: 0,
                                    reason: 'second_chair_busy',
                                    isOperationalError: true,
                                    verifierChair: null
                                };
                            }
                            retryWithOtherChair = true;
                        }
                    } finally {
                        q4InFlight = false;
                        wakeAllWaiters();
                    }
                    if (retryWithOtherChair) {
                        continue;
                    }
                }

                if (sysEnabled && !d3InFlight) {
                    d3InFlight = true;
                    try {
                        counters.firstChair++;
                        return await verifyTagCandidateWithSystemOne({
                            ...candidate,
                            endpoint: systemOne.endpoint,
                            model: systemOne.model,
                            minApproveProb: systemOne.minApproveProb,
                            minGroundedProb: systemOne.minGroundedProb,
                            timeoutMs: candidate.timeoutMs,
                            fetchImpl
                        });
                    } finally {
                        d3InFlight = false;
                        wakeAllWaiters();
                    }
                }

                // In Q4-only mode when Q4 is in cooldown/error state, fail closed instead of bypassing cooldown
                if (!sysEnabled && !q4InFlight && now < q4CooldownUntil) {
                    return {
                        approved: false,
                        choice: 'deny',
                        approveProb: 0,
                        denyProb: 0,
                        groundedProb: 0,
                        reason: 'second_chair_error',
                        isOperationalError: true,
                        error: 'Second chair verifier in cooldown',
                        verifierChair: 'second_chair'
                    };
                }

                const waitMs = q4Enabled && !q4InFlight && !forceFirstChair
                    ? nextQ4DeadlineMs(now)
                    : null;
                await waitForSlot(waitMs);
            }
        }
    };
}

function parseTagJson(raw, maxTags = 8) {
    if (typeof raw !== 'string') return null;
    const limit = Number.isFinite(Number(maxTags)) ? Math.max(0, Math.floor(Number(maxTags))) : 8;
    if (limit === 0) return null;
    const parsed = extractFirstJsonObject(raw);
    if (!parsed || typeof parsed.summary !== 'string' || !Array.isArray(parsed.tags)) {
        return null;
    }
    const summary = parsed.summary.replace(/\s+/g, ' ').trim().substring(0, 200);
    const seen = new Set();
    const tags = [];
    for (const rawTag of parsed.tags) {
        if (tags.length >= limit) break;
        if (typeof rawTag !== 'string') continue;
        const normalized = rawTag
            .toLowerCase()
            .replace(/[\[\],\r\n]+/g, ' ')
            .trim()
            .replace(/\s+/g, '-')
            .replace(/[^a-z0-9_.+-]/g, '')
            .replace(/-+/g, '-')
            .replace(/^-+|-+$/g, '')
            .substring(0, 30);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            tags.push(normalized);
        }
    }
    if (!summary || tags.length === 0) return null;
    return { summary, tags };
}

const OPERATIONAL_VERIFIER_REASONS = new Set([
    'systemone_error',
    'invalid_systemone_response',
    'second_chair_error',
    'second_chair_busy',
    'verifier_unavailable',
    'verifier_disabled'
]);

export async function generateVerifiedTags({
    content,
    fileName,
    systemPrompt,
    host,
    model = DEFAULT_TAG_MODEL,
    maxChars = 2500,
    maxTags = 8,
    numPredict = 250,
    timeoutMs = 30_000,
    verifier = null,
    maxRetries = 1,
    fetchImpl = globalThis.fetch
} = {}) {
    const baseHost = String(host || DEFAULT_OLLAMA_HOST).trim().replace(/\/+$/, '');
    const truncated = extractCodeWindow(content, maxChars);
    const basePrompt = `File: ${fileName}\n\n${truncated}`;
    const retries = Math.max(0, Number.isFinite(Number(maxRetries)) ? Math.floor(Number(maxRetries)) : 1);

    let lastCandidate = null;
    let lastVerification = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
        let result = null;
        let usedSecondChair = false;

        if (attempt > 0 && typeof verifier?.escalateWithSecondChair === 'function') {
            const escalated = await verifier.escalateWithSecondChair({
                content,
                fileName,
                systemPrompt,
                maxChars,
                maxTags,
                timeoutMs: verifier.timeoutMs ?? Math.max(timeoutMs, 45_000)
            });
            if (escalated) {
                result = escalated;
                usedSecondChair = true;
            }
        }

        if (!result) {
            const prompt = attempt === 0
                ? basePrompt
                : `${basePrompt}\n\nNote: A previous candidate was rejected for being generic or ungrounded. Cite specific functions, modules, or technologies present in the code.`;

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            let data;
            try {
                const resp = await fetchImpl(`${baseHost}/api/generate`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model,
                        system: systemPrompt,
                        prompt,
                        stream: false,
                        think: false,
                        format: 'json',
                        keep_alive: -1,
                        options: {
                            num_ctx: 16384,
                            temperature: attempt === 0 ? 0.1 : 0.25,
                            num_predict: numPredict,
                            top_p: 0.9
                        }
                    }),
                    signal: controller.signal
                });

                if (!resp.ok) {
                    const err = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
                    throw new Error(`Ollama ${resp.status}: ${err}`);
                }

                data = await resp.json();
            } finally {
                clearTimeout(timer);
            }

            result = parseTagJson(data?.response, maxTags);
            if (!result) {
                if (attempt < retries) continue;
                return { status: 'failed', result: null, verification: null, attempts: attempt + 1 };
            }
        }

        if (!verifier?.enabled) {
            return { status: 'unverified', result, verification: null, attempts: attempt + 1, escalated: usedSecondChair };
        }

        const candidate = {
            content,
            fileName,
            summary: result.summary,
            tags: result.tags,
            maxChars,
            timeoutMs: verifier.timeoutMs ?? timeoutMs
        };
        const verification = typeof verifier.verify === 'function'
            ? await verifier.verify(candidate, { forceFirstChair: usedSecondChair })
            : await verifyTagCandidateWithSystemOne({
                ...candidate,
                endpoint: verifier.endpoint,
                model: verifier.model,
                minApproveProb: verifier.minApproveProb,
                minGroundedProb: verifier.minGroundedProb,
                fetchImpl
            });

        lastCandidate = result;
        lastVerification = verification;

        if (verification.approved) {
            if (usedSecondChair && typeof verifier.recordRescue === 'function') {
                verifier.recordRescue();
            }
            return { status: 'approved', result, verification, attempts: attempt + 1, escalated: usedSecondChair };
        }
    }

    const isOperationalError = Boolean(
        lastVerification && (
            lastVerification.isOperationalError === true ||
            OPERATIONAL_VERIFIER_REASONS.has(lastVerification.reason)
        )
    );

    return {
        status: isOperationalError ? 'failed' : 'denied',
        isOperationalError,
        result: null,
        candidate: lastCandidate,
        verification: lastVerification,
        attempts: retries + 1
    };
}

export const HOST = selectPreferredEndpoint(process.env.OLLAMA_SUMMARY_HOST) || selectPreferredEndpoint(process.env.OLLAMA_URL) || DEFAULT_OLLAMA_HOST;
export const MODEL = resolveSummaryModel();
export const CONCURRENCY = Math.max(1, parseInt(process.env.OLLAMA_CONCURRENCY || String(DEFAULT_CONCURRENCY), 10) || DEFAULT_CONCURRENCY);
