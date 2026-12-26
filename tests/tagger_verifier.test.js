import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_SUMMARY_MODEL,
    DEFAULT_TAG_MODEL,
    DEFAULT_SYSTEM_ONE_HOST,
    DEFAULT_SYSTEM_ONE_MODEL,
    DEFAULT_SECOND_CHAIR_HOST,
    DEFAULT_SECOND_CHAIR_MODEL,
    resolveSummaryModel,
    resolveTagModel,
    resolveTagHost,
    resolveSystemOneConfig,
    resolveSecondChairConfig,
    extractCodeWindow,
    extractFirstJsonObject,
    isLlamaServerIdle,
    verifyTagCandidateWithSystemOne,
    verifyTagCandidateWithSecondChair,
    createChairVerifierPool,
    generateVerifiedTags,
    probeOllamaModel,
    probeSystemOne
} from '../config/ollama.js';
import { generateInlineSummary, insertBlob, populateSymbolsAndEdges } from '../scripts/sync_to_pg.js';
import { buildHomelabTagQuery, EXCLUDED_ALL_REPOS, CORE_PRIORITY_REPOS } from '../scripts/generate_homelab_tags.js';
import { pool } from '../db/pool.js';

const SYS1_URL = 'http://sys1.test:18080';
const CHAIR2_URL = 'http://chair2.test:18081';

function jsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        async json() {
            return payload;
        },
        async text() {
            return JSON.stringify(payload);
        }
    };
}

test('defaults resolve to gemma4:e2b on loopback and honor env overrides and whitespace-only guards', () => {
    assert.equal(DEFAULT_SUMMARY_MODEL, 'gemma4:e2b');
    assert.equal(DEFAULT_TAG_MODEL, 'gemma4:e2b');
    assert.equal(DEFAULT_SYSTEM_ONE_HOST, 'http://127.0.0.1:18080');
    assert.equal(DEFAULT_SYSTEM_ONE_MODEL, 'vllm-d3:q4_k_m');
    assert.equal(DEFAULT_SECOND_CHAIR_HOST, 'http://127.0.0.1:18081');
    assert.equal(DEFAULT_SECOND_CHAIR_MODEL, 'qwen4-35b-a3b:arete-wave82');

    assert.equal(resolveSummaryModel({}, { useResolvedFile: false }), 'gemma4:e2b');
    assert.equal(resolveTagModel({}, { useResolvedFile: false }), 'gemma4:e2b');
    assert.equal(resolveTagHost({}), 'http://127.0.0.1:11434');
    assert.equal(resolveTagHost({ TAG_OLLAMA_HOST: '   ' }), 'http://127.0.0.1:11434');

    const defaultSysOne = resolveSystemOneConfig({ SYSTEM_ONE_URL: '   ' }, { useResolvedFile: false });
    assert.equal(defaultSysOne.endpoint, 'http://127.0.0.1:18080');
    assert.equal(defaultSysOne.model, 'vllm-d3:q4_k_m');
    assert.equal(defaultSysOne.mode, 'auto');
    assert.equal(defaultSysOne.minApproveProb, 0.60);
    assert.equal(defaultSysOne.minGroundedProb, 0.50);

    assert.equal(resolveSummaryModel({ OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }, { useResolvedFile: false }), 'custom-sum:1b');
    assert.equal(resolveTagModel({ TAG_MODEL: 'custom-tag:2b', OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }, { useResolvedFile: false }), 'custom-tag:2b');
    assert.equal(resolveTagModel({ OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }, { useResolvedFile: false }), 'custom-sum:1b');
    assert.equal(resolveTagHost({ TAG_OLLAMA_HOST: 'http://ollama.test:11434/' }), 'http://ollama.test:11434');

    const overrideSysOne = resolveSystemOneConfig({
        SYSTEM_ONE_URL: 'http://sys1-override.test:18080/v1/systemone/',
        SYSTEM_ONE_MODEL: 'vllm-d3-flash',
        TAG_VERIFY_SYSTEM_ONE: 'true',
        TAG_SYSTEM_ONE_MIN_APPROVE: '0.85',
        TAG_SYSTEM_ONE_MIN_GROUNDED: '0.75'
    }, { useResolvedFile: false });
    assert.equal(overrideSysOne.endpoint, 'http://sys1-override.test:18080');
    assert.equal(overrideSysOne.model, 'vllm-d3-flash');
    assert.equal(overrideSysOne.mode, 'strict');
    assert.equal(overrideSysOne.minApproveProb, 0.85);
    assert.equal(overrideSysOne.minGroundedProb, 0.75);

    assert.equal(resolveSystemOneConfig({ TAG_VERIFY_SYSTEM_ONE: 'false' }, { useResolvedFile: false }).mode, 'off');
    assert.equal(resolveSystemOneConfig({ TAG_VERIFY_SYSTEM_ONE: 'off' }, { useResolvedFile: false }).mode, 'off');
});

test('probeOllamaModel and probeSystemOne match installed model tags accurately', async () => {
    const ollamaOk = await probeOllamaModel('http://127.0.0.1:11434', 'gemma4:e2b', {
        fetchImpl: async (url) => {
            assert.equal(url, 'http://127.0.0.1:11434/api/tags');
            return jsonResponse({ models: [{ name: 'gemma4:e2b' }, { name: 'snowflake-arctic-embed2:latest' }] });
        }
    });
    assert.equal(ollamaOk.reachable, true);
    assert.equal(ollamaOk.hasModel, true);

    const ollamaLatestMatch = await probeOllamaModel('http://127.0.0.1:11434', 'snowflake-arctic-embed2', {
        fetchImpl: async () => jsonResponse({ models: [{ name: 'snowflake-arctic-embed2:latest' }] })
    });
    assert.equal(ollamaLatestMatch.hasModel, true);

    const sysOneOk = await probeSystemOne(SYS1_URL, 'vllm-d3:q4_k_m', {
        fetchImpl: async (url) => {
            assert.equal(url, `${SYS1_URL}/v1/models`);
            return jsonResponse({ data: [{ id: 'vllm-d3:q4_k_m' }] });
        }
    });
    assert.equal(sysOneOk.reachable, true);
    assert.equal(sysOneOk.hasModel, true);

    const sysOneDown = await probeSystemOne(SYS1_URL, 'vllm-d3:q4_k_m', {
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    assert.equal(sysOneDown.reachable, false);
    assert.equal(sysOneDown.hasModel, false);
    assert.match(sysOneDown.error, /ECONNREFUSED/);
});

test('generateVerifiedTags sends think:false + format:json to gemma4:e2b and approves grounded output', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body });
        if (url.endsWith('/api/generate')) {
            return jsonResponse({
                response: JSON.stringify({
                    summary: 'Resolves Ollama model, host, and System-1 classifier configuration.',
                    tags: ['Ollama', 'Config', 'System-One']
                })
            });
        }
        if (url.endsWith('/v1/systemone')) {
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.99, deny: 0.01 } },
                    is_grounded: { noul: 0.95 }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const outcome = await generateVerifiedTags({
        content: 'export function resolveTagModel() { return "gemma4:e2b"; }\n// enough content for test',
        fileName: 'config/ollama.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        model: 'gemma4:e2b',
        verifier: {
            enabled: true,
            endpoint: SYS1_URL,
            model: 'vllm-d3:q4_k_m',
            minApproveProb: 0.60,
            minGroundedProb: 0.50
        },
        fetchImpl
    });

    assert.equal(outcome.status, 'approved');
    assert.equal(outcome.attempts, 1);
    assert.deepEqual(outcome.result.tags, ['ollama', 'config', 'system-one']);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/generate');
    assert.equal(calls[0].body.model, 'gemma4:e2b');
    assert.equal(calls[0].body.think, false);
    assert.equal(calls[0].body.format, 'json');
    assert.equal(calls[1].url, `${SYS1_URL}/v1/systemone`);
    assert.equal(calls[1].body.model, 'vllm-d3:q4_k_m');
});

test('generateVerifiedTags retries once with corrective feedback on denial and rejects double denial', async () => {
    let genCount = 0;
    let sysCount = 0;
    const prompts = [];

    const approveOnRetryFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/api/generate')) {
            genCount++;
            prompts.push(body.prompt);
            return jsonResponse({
                response: genCount === 1
                    ? '{"summary":"This file contains code.","tags":["code","file"]}'
                    : '{"summary":"PostgreSQL pool setup helper with query retry logic.","tags":["postgres","pool"]}'
            });
        }
        sysCount++;
        return jsonResponse({
            answers: {
                verdict: {
                    choice: sysCount === 1 ? 'deny' : 'approve',
                    probabilities: sysCount === 1 ? { approve: 0.02, deny: 0.98 } : { approve: 0.97, deny: 0.03 }
                },
                is_grounded: { noul: sysCount === 1 ? 0.30 : 0.96 }
            }
        });
    };

    const retryOk = await generateVerifiedTags({
        content: 'export function createPool() { return new Pool(); }',
        fileName: 'db/pool.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m' },
        fetchImpl: approveOnRetryFetch
    });
    assert.equal(retryOk.status, 'approved');
    assert.equal(retryOk.attempts, 2);
    assert.match(prompts[1], /previous candidate was rejected/i);

    const alwaysDenyFetch = async (url) => {
        if (url.endsWith('/api/generate')) {
            return jsonResponse({ response: '{"summary":"Stripe payment webhook middleware.","tags":["stripe","webhooks"]}' });
        }
        return jsonResponse({
            answers: {
                verdict: { choice: 'deny', probabilities: { approve: 0.01, deny: 0.99 } },
                is_grounded: { noul: 0.01 }
            }
        });
    };

    const denied = await generateVerifiedTags({
        content: 'export function resolveTagModel() { return "gemma4:e2b"; }',
        fileName: 'config/ollama.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m' },
        fetchImpl: alwaysDenyFetch
    });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.result, null);
    assert.equal(denied.attempts, 2);
    assert.equal(denied.verification.reason, 'classifier_denied');
});

test('generateVerifiedTags retries/escalates on attempt-0 malformed JSON and rejects non-string summary/tags coercion', async () => {
    let genCount = 0;
    const outcome = await generateVerifiedTags({
        content: 'export function safeParse() { return true; }',
        fileName: 'parse.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier: { enabled: false },
        fetchImpl: async () => {
            genCount++;
            if (genCount === 1) {
                return jsonResponse({ response: '{"summary":{"text":"bad object"},"tags":[null,{},true,"only-one"]}' });
            }
            return jsonResponse({
                response: 'Replaces {legacy}:\n{"summary":"Valid parser helper for JSON payloads.","tags":["json","parser",null,123]}'
            });
        }
    });
    assert.equal(genCount, 2);
    assert.equal(outcome.status, 'unverified');
    assert.equal(outcome.attempts, 2);
    assert.equal(outcome.result.summary, 'Valid parser helper for JSON payloads.');
    assert.deepEqual(outcome.result.tags, ['json', 'parser']);

    const extracted = extractFirstJsonObject('Note {old} -> {"summary":"Clean","tags":["a"]} done {extra}');
    assert.deepEqual(extracted, { summary: 'Clean', tags: ['a'] });
});

test('verifyTagCandidateWithSystemOne fails closed on HTTP 500, low probabilities, and malformed responses', async () => {
    const httpErr = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: SYS1_URL,
        fetchImpl: async () => jsonResponse({ error: 'boom' }, 500)
    });
    assert.equal(httpErr.approved, false);
    assert.equal(httpErr.reason, 'systemone_error');

    const lowGrounded = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: SYS1_URL,
        minApproveProb: 0.60,
        minGroundedProb: 0.50,
        fetchImpl: async () => jsonResponse({
            answers: {
                verdict: { choice: 'approve', probabilities: { approve: 0.90, deny: 0.10 } },
                is_grounded: { noul: 0.25 }
            }
        })
    });
    assert.equal(lowGrounded.approved, false);
    assert.equal(lowGrounded.reason, 'low_grounded_prob');

    const lowApprove = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: SYS1_URL,
        minApproveProb: 0.70,
        minGroundedProb: 0.50,
        fetchImpl: async () => jsonResponse({
            answers: {
                verdict: { choice: 'approve', probabilities: { approve: 0.55, deny: 0.45 } },
                is_grounded: { noul: 0.90 }
            }
        })
    });
    assert.equal(lowApprove.approved, false);
    assert.equal(lowApprove.reason, 'low_approve_prob');

    const badJson = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: SYS1_URL,
        fetchImpl: async () => jsonResponse({ unexpected: true })
    });
    assert.equal(badJson.approved, false);
    assert.equal(badJson.reason, 'invalid_systemone_response');
});

test('generateInlineSummary sends think:false + gemma4:e2b, handles missing response, and rejects denied summaries', async () => {
    const sampleCode = 'export function calculateTotal(items) { return items.reduce((sum, item) => sum + item.price, 0); }';
    let capturedBody = null;

    const missingResp = await generateInlineSummary(sampleCode, 'cart.js', {
        force: true,
        host: 'http://127.0.0.1:11434/',
        model: 'gemma4:e2b',
        verifySystemOne: false,
        fetchImpl: async (url, init) => {
            assert.equal(url, 'http://127.0.0.1:11434/api/generate');
            capturedBody = JSON.parse(init.body);
            return jsonResponse({ thinking: 'consumed all tokens' });
        }
    });
    assert.equal(capturedBody.model, 'gemma4:e2b');
    assert.equal(capturedBody.think, false);
    assert.equal(missingResp, sampleCode);

    const deniedSummary = await generateInlineSummary(sampleCode, 'cart.js', {
        force: true,
        host: 'http://127.0.0.1:11434',
        model: 'gemma4:e2b',
        verifySystemOne: true,
        systemOneEndpoint: SYS1_URL,
        systemOneModel: 'vllm-d3:q4_k_m',
        fetchImpl: async (url) => {
            if (url.endsWith('/api/generate')) {
                return jsonResponse({ response: 'Express middleware handling JWT OAuth callbacks.' });
            }
            return jsonResponse({
                answers: {
                    verdict: { choice: 'deny', probabilities: { approve: 0.01, deny: 0.99 } },
                    is_grounded: { noul: 0.01 }
                }
            });
        }
    });
    assert.equal(deniedSummary, sampleCode);

    const approvedSummary = await generateInlineSummary(sampleCode, 'cart.js', {
        force: true,
        host: 'http://127.0.0.1:11434',
        model: 'gemma4:e2b',
        verifySystemOne: true,
        systemOneEndpoint: SYS1_URL,
        systemOneModel: 'vllm-d3:q4_k_m',
        fetchImpl: async (url) => {
            if (url.endsWith('/api/generate')) {
                return jsonResponse({ response: 'Calculates the total price of an array of items using reduce.' });
            }
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.98, deny: 0.02 } },
                    is_grounded: { noul: 0.96 }
                }
            });
        }
    });
    assert.equal(approvedSummary, 'Calculates the total price of an array of items using reduce.');
});

test('buildHomelabTagQuery deduplicates latest-per-file, excludes umbrella homelab, prioritizes core repos, and accepts single-tag summaries', () => {
    const allQuery = buildHomelabTagQuery({ limit: 50 });
    assert.match(allQuery.queryText, /DISTINCT ON \(b\.repository_id, b\.file_path\)/);
    assert.match(allQuery.queryText, /b\.size >= 40/);
    assert.match(allQuery.queryText, /LIMIT \$3/);
    assert.ok(EXCLUDED_ALL_REPOS.includes('homelab'));
    assert.deepEqual(allQuery.params[0], EXCLUDED_ALL_REPOS);
    assert.deepEqual(allQuery.params[1], CORE_PRIORITY_REPOS);
    assert.equal(allQuery.params[2], 50);

    // Confirm single-tag output matches buildHomelabTagQuery's idempotency regex
    const singleTagSummary = 'Single purpose helper [postgres]';
    const pgRegex = / \[[a-z0-9_.+-]+(,\s*[a-z0-9_.+-]+)*\]$/;
    assert.match(allQuery.queryText, /\\\[\[a-z0-9_\.\+-\]\+\(,\\s\*\[a-z0-9_\.\+-\]\+\)\*\\\]\$/);
    assert.match(singleTagSummary, pgRegex);

    const repoQuery = buildHomelabTagQuery({ repoFilter: 'krusch-git' });
    assert.match(repoQuery.queryText, /r\.name = \$1/);
    assert.doesNotMatch(repoQuery.queryText, /LIMIT \$/);
    assert.deepEqual(repoQuery.params, ['krusch-git']);
});

test('generateVerifiedTags collapses multiline summaries and sanitizes tag tokens to single-line canonical format', async () => {
    const outcome = await generateVerifiedTags({
        content: 'export function parseConfig() { return true; }',
        fileName: 'config.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier: { enabled: false },
        fetchImpl: async () => jsonResponse({
            response: JSON.stringify({
                summary: 'Loads runtime\n  configuration   from environment variables.',
                tags: ['Env Vars', '[config],', 'node.js', 'CONFIG', 'bad\ntag!']
            })
        })
    });

    assert.equal(outcome.status, 'unverified');
    assert.equal(outcome.result.summary, 'Loads runtime configuration from environment variables.');
    assert.deepEqual(outcome.result.tags, ['env-vars', 'config', 'node.js', 'bad-tag']);
    const formatted = `${outcome.result.summary} [${outcome.result.tags.join(', ')}]`;
    assert.match(formatted, / \[[a-z0-9_.+-]+(,\s*[a-z0-9_.+-]+)*\]$/);
    assert.doesNotMatch(formatted, /\n/);
});

test('resolveSecondChairConfig defaults and env overrides', () => {
    assert.equal(DEFAULT_SECOND_CHAIR_HOST, 'http://127.0.0.1:18081');
    assert.equal(DEFAULT_SECOND_CHAIR_MODEL, 'qwen4-35b-a3b:arete-wave82');

    const defaults = resolveSecondChairConfig({ SECOND_CHAIR_URL: '   ' }, { useResolvedFile: false });
    assert.equal(defaults.endpoint, 'http://127.0.0.1:18081');
    assert.equal(defaults.model, 'qwen4-35b-a3b:arete-wave82');
    assert.equal(defaults.mode, 'auto');
    assert.equal(defaults.minGroundedProb, 0.50);

    const overridden = resolveSecondChairConfig({
        SECOND_CHAIR_URL: 'http://chair2-override.test:18080/v1/chat/completions/',
        SECOND_CHAIR_MODEL: 'qwen4-custom',
        TAG_VERIFY_SECOND_CHAIR: 'off',
        TAG_SYSTEM_ONE_MIN_GROUNDED: '0.7'
    }, { useResolvedFile: false });
    assert.equal(overridden.endpoint, 'http://chair2-override.test:18080');
    assert.equal(overridden.model, 'qwen4-custom');
    assert.equal(overridden.mode, 'off');
    assert.equal(overridden.minGroundedProb, 0.7);
});

test('isLlamaServerIdle checks /slots and fails closed on errors', async () => {
    assert.equal(
        await isLlamaServerIdle(CHAIR2_URL, {
            fetchImpl: async (url) => {
                assert.equal(url, `${CHAIR2_URL}/slots`);
                return jsonResponse([{ id: 0, is_processing: false }]);
            }
        }),
        true
    );
    assert.equal(
        await isLlamaServerIdle(CHAIR2_URL, {
            fetchImpl: async () => jsonResponse([{ id: 0, is_processing: true }])
        }),
        false
    );
    assert.equal(
        await isLlamaServerIdle(CHAIR2_URL, {
            fetchImpl: async () => jsonResponse({ error: 'down' }, 503)
        }),
        false
    );
    assert.equal(
        await isLlamaServerIdle(CHAIR2_URL, {
            fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
        }),
        false
    );
});

test('verifyTagCandidateWithSecondChair sends max_tokens:384 + json_object and fails closed on deny, low grounded, bad JSON, and HTTP 500', async () => {
    let capturedBody = null;
    const approved = await verifyTagCandidateWithSecondChair({
        content: 'export function resolveConfig() {}',
        fileName: 'config.js',
        summary: 'Resolves runtime config.',
        tags: ['config'],
        endpoint: CHAIR2_URL,
        fetchImpl: async (url, init) => {
            assert.equal(url, `${CHAIR2_URL}/v1/chat/completions`);
            capturedBody = JSON.parse(init.body);
            return jsonResponse({
                choices: [{ message: { content: 'Result {ok}: {"verdict":"approve","grounded":0.92}' } }]
            });
        }
    });
    assert.equal(capturedBody.max_tokens, 384);
    assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
    assert.equal(approved.approved, true);
    assert.equal(approved.verifierChair, 'second_chair');
    assert.equal(approved.groundedProb, 0.92);

    const denied = await verifyTagCandidateWithSecondChair({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Stripe webhook middleware.',
        tags: ['stripe'],
        endpoint: CHAIR2_URL,
        fetchImpl: async () => jsonResponse({
            choices: [{ message: { content: '{"verdict":"deny","grounded":0.05}' } }]
        })
    });
    assert.equal(denied.approved, false);
    assert.equal(denied.choice, 'deny');
    assert.equal(denied.reason, 'classifier_denied');

    const lowGrounded = await verifyTagCandidateWithSecondChair({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: CHAIR2_URL,
        minGroundedProb: 0.6,
        fetchImpl: async () => jsonResponse({
            choices: [{ message: { content: '{"verdict":"approve","grounded":0.3}' } }]
        })
    });
    assert.equal(lowGrounded.approved, false);
    assert.equal(lowGrounded.reason, 'low_grounded_prob');

    const badJson = await verifyTagCandidateWithSecondChair({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: CHAIR2_URL,
        fetchImpl: async () => jsonResponse({
            choices: [{ message: { content: 'not valid json' } }]
        })
    });
    assert.equal(badJson.approved, false);
    assert.equal(badJson.reason, 'second_chair_error');

    const httpErr = await verifyTagCandidateWithSecondChair({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: CHAIR2_URL,
        fetchImpl: async () => jsonResponse({ error: 'boom' }, 500)
    });
    assert.equal(httpErr.approved, false);
    assert.equal(httpErr.reason, 'second_chair_error');
});

test('createChairVerifierPool routes idle Q4, prevents double-booking, yields when busy, enforces disabled/Q4-only cooldowns, and wakes all waiters without deadlock', async () => {
    // 1. Both chairs disabled -> fail closed immediately without calling fetch
    const disabledPool = createChairVerifierPool({
        systemOne: { enabled: false },
        secondChair: { enabled: false },
        fetchImpl: async () => { throw new Error('Should not fetch when disabled'); }
    });
    const disabledRes = await disabledPool.verify({ content: 'x', fileName: 'x.js', summary: 'x', tags: ['x'] });
    assert.equal(disabledRes.approved, false);
    assert.equal(disabledRes.reason, 'verifier_disabled');

    // 2. Q4-only mode honors cooldown without hammering downed server
    let q4OnlyCalls = 0;
    const q4OnlyPool = createChairVerifierPool({
        systemOne: { enabled: false },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        cooldownMs: 60_000,
        fetchImpl: async (url) => {
            if (url.endsWith('/slots')) return jsonResponse([{ id: 0, is_processing: false }]);
            q4OnlyCalls++;
            return jsonResponse({ error: 'down' }, 500);
        }
    });
    const q4Fail1 = await q4OnlyPool.verify({ content: 'x', fileName: 'x.js', summary: 'x', tags: ['x'] });
    const q4Fail2 = await q4OnlyPool.verify({ content: 'x', fileName: 'x.js', summary: 'x', tags: ['x'] });
    assert.equal(q4Fail1.reason, 'second_chair_error');
    assert.equal(q4Fail2.reason, 'second_chair_error');
    assert.equal(q4OnlyCalls, 1);

    // 3. Dual-chair pool: idle Q4, busy yield, cooldown fallback
    let releaseQ4;
    const q4Gate = new Promise((r) => { releaseQ4 = r; });
    const q4Calls = [];
    let q4Busy = false;
    let q4Status = 200;

    const fetchImpl = async (url) => {
        if (url.endsWith('/slots')) {
            return jsonResponse([{ id: 0, is_processing: q4Busy }]);
        }
        if (url.endsWith('/v1/chat/completions')) {
            q4Calls.push(url);
            if (q4Calls.length === 1) await q4Gate;
            if (q4Status !== 200) return jsonResponse({ error: 'fail' }, q4Status);
            return jsonResponse({ choices: [{ message: { content: '{"verdict":"approve","grounded":0.95}' } }] });
        }
        if (url.endsWith('/v1/systemone')) {
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.99, deny: 0.01 } },
                    is_grounded: { noul: 0.97 }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const poolVerifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m', minApproveProb: 0.6, minGroundedProb: 0.5 },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        cooldownMs: 60_000,
        yieldBackoffMs: 0,
        fetchImpl
    });

    const p1 = poolVerifier.verify({ content: 'const a = 1;', fileName: 'a.js', summary: 'Defines a.', tags: ['const'] });
    const p2 = poolVerifier.verify({ content: 'const b = 2;', fileName: 'b.js', summary: 'Defines b.', tags: ['const'] });
    releaseQ4();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.verifierChair, 'second_chair');
    assert.equal(r2.verifierChair, 'first_chair');
    assert.equal(poolVerifier.stats().secondChair, 1);
    assert.equal(poolVerifier.stats().firstChair, 1);

    q4Busy = true;
    const r3 = await poolVerifier.verify({ content: 'const c = 3;', fileName: 'c.js', summary: 'Defines c.', tags: ['const'] });
    assert.equal(r3.verifierChair, 'first_chair');
    assert.equal(poolVerifier.stats().secondChairYielded, 1);

    q4Busy = false;
    q4Status = 500;
    const r4 = await poolVerifier.verify({ content: 'const d = 4;', fileName: 'd.js', summary: 'Defines d.', tags: ['const'] });
    assert.equal(r4.verifierChair, 'first_chair');
    assert.equal(poolVerifier.stats().secondChairFallbacks, 1);
    const q4CountAfterError = q4Calls.length;
    const r5 = await poolVerifier.verify({ content: 'const e = 5;', fileName: 'e.js', summary: 'Defines e.', tags: ['const'] });
    assert.equal(r5.verifierChair, 'first_chair');
    assert.equal(q4Calls.length, q4CountAfterError);
});

test('createChairVerifierPool broadcasts wakeups to all waiters so mixed escalation + verify callers never deadlock', async () => {
    let releaseD3;
    let releaseQ4;
    const d3Gate = new Promise((r) => { releaseD3 = r; });
    const q4Gate = new Promise((r) => { releaseQ4 = r; });
    let d3Count = 0;
    let q4Busy = false;

    const verifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m', minApproveProb: 0.6, minGroundedProb: 0.5 },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        yieldBackoffMs: 500,
        fetchImpl: async (url) => {
            if (url.endsWith('/slots')) return jsonResponse([{ id: 0, is_processing: q4Busy }]);
            if (url.endsWith('/v1/systemone')) {
                d3Count++;
                if (d3Count === 1) await d3Gate;
                return jsonResponse({ answers: { verdict: { choice: 'approve', probabilities: { approve: 0.99, deny: 0.01 } } } });
            }
            if (url.endsWith('/v1/chat/completions')) {
                await q4Gate;
                return jsonResponse({ choices: [{ message: { content: '{"verdict":"approve","grounded":0.95}' } }] });
            }
            throw new Error(`Unexpected URL: ${url}`);
        }
    });

    const w1 = verifier.verify({ content: 'a', fileName: '1.js', summary: 'One.', tags: ['one'] }); // holds Q4
    const w2 = verifier.verify({ content: 'b', fileName: '2.js', summary: 'Two.', tags: ['two'] }); // holds D3
    const e1 = verifier.escalateWithSecondChair({ content: 'c', fileName: '3.js', systemPrompt: 's' });
    const e2 = verifier.escalateWithSecondChair({ content: 'd', fileName: '4.js', systemPrompt: 's' });
    const w4 = verifier.verify({ content: 'e', fileName: '5.js', summary: 'Five.', tags: ['five'] }); // must NOT deadlock!

    q4Busy = true;
    releaseD3();
    releaseQ4();

    const results = await Promise.all([w1, w2, e1, e2, w4]);
    assert.equal(results[0].approved, true);
    assert.equal(results[1].approved, true);
    assert.equal(results[2], null);
    assert.equal(results[3], null);
    assert.equal(results[4].approved, true);
});

test('createChairVerifierPool queues excess workers until Q4 or D3 frees up without D3 HTTP pile-up', async () => {
    const q4Gates = [];
    let releaseD3;
    const d3Gate = new Promise((r) => { releaseD3 = r; });
    const assignments = [];

    const fetchImpl = async (url, init) => {
        if (url.endsWith('/slots')) {
            return jsonResponse([{ id: 0, is_processing: false }]);
        }
        if (url.endsWith('/v1/chat/completions')) {
            const body = JSON.parse(init.body);
            const name = body.messages[1].content.match(/File: (\S+)/)[1];
            assignments.push({ name, chair: 'second_chair' });
            await new Promise((r) => { q4Gates.push(r); });
            return jsonResponse({ choices: [{ message: { content: '{"verdict":"approve","grounded":0.95}' } }] });
        }
        if (url.endsWith('/v1/systemone')) {
            const body = JSON.parse(init.body);
            const name = body.state.match(/File: (\S+)/)[1];
            assignments.push({ name, chair: 'first_chair' });
            await d3Gate;
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.99, deny: 0.01 } },
                    is_grounded: { noul: 0.97 }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const poolVerifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m', minApproveProb: 0.6, minGroundedProb: 0.5 },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        fetchImpl
    });

    const p1 = poolVerifier.verify({ content: 'const a = 1;', fileName: 'f1.js', summary: 'One.', tags: ['one'] });
    const p2 = poolVerifier.verify({ content: 'const b = 2;', fileName: 'f2.js', summary: 'Two.', tags: ['two'] });
    const p3 = poolVerifier.verify({ content: 'const c = 3;', fileName: 'f3.js', summary: 'Three.', tags: ['three'] });
    const p4 = poolVerifier.verify({ content: 'const d = 4;', fileName: 'f4.js', summary: 'Four.', tags: ['four'] });

    try {
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(assignments.length, 2);
        assert.deepEqual(
            [...assignments].sort((a, b) => a.name.localeCompare(b.name)),
            [
                { name: 'f1.js', chair: 'second_chair' },
                { name: 'f2.js', chair: 'first_chair' }
            ]
        );

        q4Gates.shift()();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(assignments[2], { name: 'f3.js', chair: 'second_chair' });
        assert.equal(assignments.length, 3);

        q4Gates.shift()();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(assignments[3], { name: 'f4.js', chair: 'second_chair' });
    } finally {
        while (q4Gates.length > 0) q4Gates.shift()();
        releaseD3();
    }
    await Promise.all([p1, p2, p3, p4]);
    assert.equal(poolVerifier.stats().secondChair, 3);
    assert.equal(poolVerifier.stats().firstChair, 1);
});

test('extractCodeWindow returns short text untouched and 80/20 head+tail for long files', () => {
    const shortText = 'export const a = 1;';
    assert.equal(extractCodeWindow(shortText, 2500), shortText);

    const head = 'H'.repeat(120);
    const mid = 'M'.repeat(100);
    const tail = 'T'.repeat(80);
    const windowed = extractCodeWindow(head + mid + tail, 100);
    assert.equal(windowed, `${'H'.repeat(80)}\n...\n${'T'.repeat(20)}`);
});

test('verifyTagCandidateWithSystemOne sends single verdict question and EXCLUDED_ALL_REPOS skips third-party repos', async () => {
    let capturedBody = null;
    const res = await verifyTagCandidateWithSystemOne({
        content: 'export function ping() { return "pong"; }',
        fileName: 'ping.js',
        summary: 'Returns pong for health checks.',
        tags: ['health', 'ping'],
        endpoint: SYS1_URL,
        minApproveProb: 0.60,
        fetchImpl: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.96, deny: 0.04 } }
                }
            });
        }
    });
    assert.deepEqual(Object.keys(capturedBody.questions), ['verdict']);
    assert.equal(res.approved, true);
    assert.equal(res.approveProb, 0.96);
    assert.equal(res.groundedProb, 0.96);
    assert.equal(res.reason, 'approved');

    for (const repo of ['vllm', 'cult-ui', 'dbos-worker', 'express']) {
        assert.ok(EXCLUDED_ALL_REPOS.includes(repo), `Expected ${repo} in EXCLUDED_ALL_REPOS`);
    }
});

test('generateVerifiedTags escalates denied candidates to Qwen4 with max_tokens:768 and forces independent D3 verification', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ url, body });
        if (url.endsWith('/slots')) {
            return jsonResponse([{ id: 0, is_processing: false }]);
        }
        if (url.endsWith('/api/generate')) {
            return jsonResponse({
                response: '{"summary":"This file contains code.","tags":["code","file"]}'
            });
        }
        if (url.endsWith('/v1/chat/completions')) {
            if (body.messages[0].content.includes('strict code-metadata verifier')) {
                return jsonResponse({
                    choices: [{ message: { content: '{"verdict":"deny","grounded":0.1}' } }]
                });
            }
            return jsonResponse({
                choices: [{ message: { content: '{"summary":"MCP server exposing git-engine search and graph tools via @modelcontextprotocol/sdk.","tags":["mcp","git","search","sdk"]}' } }]
            });
        }
        if (url.endsWith('/v1/systemone')) {
            return jsonResponse({
                answers: {
                    verdict: { choice: 'approve', probabilities: { approve: 0.99, deny: 0.01 } }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const verifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m', minApproveProb: 0.6, minGroundedProb: 0.5 },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        fetchImpl
    });

    const outcome = await generateVerifiedTags({
        content: 'export function registerTools() {}',
        fileName: 'server/mcp.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier,
        fetchImpl
    });

    assert.equal(outcome.status, 'approved');
    assert.equal(outcome.escalated, true);
    assert.equal(outcome.attempts, 2);
    assert.equal(verifier.stats().secondChairEscalations, 1);
    assert.equal(verifier.stats().secondChairRescues, 1);
    assert.equal(verifier.stats().firstChair, 1);
    assert.equal(verifier.stats().secondChair, 1);
    assert.ok(calls.at(-1).url.endsWith('/v1/systemone'));
    assert.equal(calls.filter(c => c.url.endsWith('/api/generate')).length, 1);
    const escalationCall = calls.find(c => c.url.endsWith('/v1/chat/completions') && !c.body.messages[0].content.includes('strict code-metadata verifier'));
    assert.equal(escalationCall.body.max_tokens, 768);
});

test('generateVerifiedTags falls back cleanly to E2B retry when Q4 is busy during escalation', async () => {
    let ollamaCalls = 0;
    let q4Busy = false;
    const fetchImpl = async (url) => {
        if (url.endsWith('/slots')) {
            return jsonResponse([{ id: 0, is_processing: q4Busy }]);
        }
        if (url.endsWith('/api/generate')) {
            ollamaCalls++;
            if (ollamaCalls === 1) {
                q4Busy = true;
                return jsonResponse({ response: '{"summary":"This file contains code.","tags":["code","file"]}' });
            }
            return jsonResponse({ response: '{"summary":"Health endpoint returning service uptime and DB status.","tags":["health","express","api"]}' });
        }
        if (url.endsWith('/v1/systemone')) {
            return jsonResponse({
                answers: {
                    verdict: {
                        choice: ollamaCalls === 1 ? 'deny' : 'approve',
                        probabilities: ollamaCalls === 1 ? { approve: 0.05, deny: 0.95 } : { approve: 0.97, deny: 0.03 }
                    }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const verifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: SYS1_URL, model: 'vllm-d3:q4_k_m', minApproveProb: 0.6, minGroundedProb: 0.5 },
        secondChair: { enabled: true, endpoint: CHAIR2_URL, model: 'qwen4-35b-a3b:arete-wave82', minGroundedProb: 0.5 },
        fetchImpl
    });

    const outcome = await generateVerifiedTags({
        content: 'app.get("/health", (req, res) => res.json({ ok: true }));',
        fileName: 'server/health.js',
        systemPrompt: 'Return JSON.',
        host: 'http://127.0.0.1:11434',
        verifier,
        fetchImpl
    });

    assert.equal(outcome.status, 'approved');
    assert.equal(outcome.escalated, false);
    assert.equal(outcome.attempts, 2);
    assert.equal(ollamaCalls, 2);
    assert.equal(verifier.stats().secondChairEscalations, 0);
    assert.equal(verifier.stats().secondChairRescues, 0);
});

test('sync_to_pg preserves existing verified summaries on re-embed and scopes symbol deletes to (repository_id, file_path)', async () => {
    const queries = [];
    const verifiedSummary = 'Verified auth helper [auth, jwt]';
    const fakePool = {
        async connect() {
            return {
                async query(sql, params) {
                    queries.push({ sql, params });
                    return { rows: [] };
                },
                release() {}
            };
        }
    };

    const prevReembed = process.env.REEMBED_STALE_MODEL;
    const prevSkip = process.env.SKIP_LLM_SUMMARY;
    process.env.REEMBED_STALE_MODEL = 'true';
    process.env.SKIP_LLM_SUMMARY = 'true';
    try {
        const buf = Buffer.from('export function verifyJwt(token) { return Boolean(token); }\n');
        await insertBlob(1, buf, '/tmp/mock/src/auth.js', '/tmp/mock', undefined, 'demo', {
            queryFn: async (sql, params) => {
                queries.push({ sql, params });
                if (/SELECT id, embedding/i.test(sql)) {
                    return { rows: [{ id: 'sha', embedding: '[0.1]', embed_model: 'old-model', symbol_spine: 'verifyJwt', summary: verifiedSummary }] };
                }
                return { rows: [] };
            },
            poolImpl: fakePool,
            embedCentroidFn: async () => new Array(1024).fill(0.01),
            embedModel: 'snowflake-arctic-embed2'
        });
        const upsert = queries.find(q => /INSERT INTO blobs/i.test(q.sql));
        assert.ok(upsert, 'Expected upsert query');
        assert.match(upsert.sql, /summary = COALESCE\(blobs\.summary, EXCLUDED\.summary\)/);
        assert.equal(upsert.params[7], verifiedSummary);

        queries.length = 0;
        await populateSymbolsAndEdges('same-sha', 1, buf, 'b/index.js', '.js', {
            poolImpl: fakePool,
            extractFn: () => ({ symbols: [], imports: [] })
        });
        const symDel = queries.find(q => /DELETE FROM code_symbols/i.test(q.sql));
        assert.ok(symDel);
        assert.doesNotMatch(symDel.sql, /blob_id\s*=/);
        assert.deepEqual(symDel.params, [1, 'b/index.js']);
    } finally {
        if (prevReembed === undefined) delete process.env.REEMBED_STALE_MODEL;
        else process.env.REEMBED_STALE_MODEL = prevReembed;
        if (prevSkip === undefined) delete process.env.SKIP_LLM_SUMMARY;
        else process.env.SKIP_LLM_SUMMARY = prevSkip;
    }
});

test('escalateWithSecondChair waits through premature D3 wakeups and gets Q4 before queued verifiers', async () => {
    let releaseQ4Verify;
    const q4VerifyGate = new Promise((r) => { releaseQ4Verify = r; });
    let releaseD3;
    const d3Gate = new Promise((r) => { releaseD3 = r; });
    let q4ChatCalls = 0;

    const fakeFetch = async (url) => {
        const u = String(url);
        if (u.includes('/slots')) {
            return { ok: true, json: async () => [{ is_processing: false }] };
        }
        if (u.includes('/v1/chat/completions')) {
            q4ChatCalls++;
            if (q4ChatCalls === 1) {
                await q4VerifyGate;
                return { ok: true, json: async () => ({ choices: [{ message: { content: '{"verdict":"approve","grounded":0.95}' } }] }) };
            }
            return { ok: true, json: async () => ({ choices: [{ message: { content: '{"summary":"Rescued helper","tags":["helper","util"]}' } }] }) };
        }
        if (u.includes('/v1/systemone')) {
            await d3Gate;
            return {
                ok: true,
                json: async () => ({
                    outputs: {
                        verdict: { probabilities: { approve: 0.96, deny: 0.04 } }
                    }
                })
            };
        }
        throw new Error(`Unexpected URL: ${u}`);
    };

    const verifier = createChairVerifierPool({
        systemOne: { enabled: true, endpoint: 'http://sys1.test:18080', model: 'vllm-d3', minApproveProb: 0.7, minGroundedProb: 0.7 },
        secondChair: { enabled: true, endpoint: 'http://chair2.test:18080', model: 'qwen4', minGroundedProb: 0.7 },
        yieldBackoffMs: 0,
        fetchImpl: fakeFetch
    });

    // 1. Occupy Q4 with a verify call and D3 with another verify call
    const pQ4 = verifier.verify({ content: 'const a = 1;', fileName: 'a.js', summary: 'A', tags: ['a'] });
    await new Promise((r) => setTimeout(r, 15));
    const pD3 = verifier.verify({ content: 'const b = 2;', fileName: 'b.js', summary: 'B', tags: ['b'] });
    await new Promise((r) => setTimeout(r, 15));

    // 2. Start escalation while BOTH Q4 and D3 are in-flight
    const pEsc = verifier.escalateWithSecondChair({ content: 'const c = 3;', fileName: 'c.js' });
    await new Promise((r) => setTimeout(r, 15));

    // 3. Complete D3 FIRST — triggers wakeAllWaiters() while q4InFlight is still true
    releaseD3();
    await pD3;
    await new Promise((r) => setTimeout(r, 15));

    // 4. Now complete Q4 — escalation must still be waiting and win Q4 cleanly
    releaseQ4Verify();
    const [, escResult] = await Promise.all([pQ4, pEsc]);
    assert.ok(escResult, 'escalateWithSecondChair must survive premature D3 wakeups and acquire Q4');
    assert.strictEqual(escResult.summary, 'Rescued helper');
    assert.strictEqual(verifier.stats().secondChairEscalations, 1);
});

after(async () => {
    await pool.end();
});
