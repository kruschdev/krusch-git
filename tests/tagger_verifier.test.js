import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_SUMMARY_MODEL,
    DEFAULT_TAG_MODEL,
    DEFAULT_SYSTEM_ONE_HOST,
    DEFAULT_SYSTEM_ONE_MODEL,
    resolveSummaryModel,
    resolveTagModel,
    resolveTagHost,
    resolveSystemOneConfig,
    verifyTagCandidateWithSystemOne,
    generateVerifiedTags,
    probeOllamaModel,
    probeSystemOne
} from '../config/ollama.js';
import { generateInlineSummary } from '../scripts/sync_to_pg.js';
import { buildHomelabTagQuery, EXCLUDED_ALL_REPOS, CORE_PRIORITY_REPOS } from '../scripts/generate_homelab_tags.js';
import { pool } from '../db/pool.js';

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

test('defaults resolve to gemma4:e2b on 3rd Chair and vllm-d3:q4_k_m on 1st Chair while honoring env overrides', () => {
    assert.equal(DEFAULT_SUMMARY_MODEL, 'gemma4:e2b');
    assert.equal(DEFAULT_TAG_MODEL, 'gemma4:e2b');
    assert.equal(DEFAULT_SYSTEM_ONE_HOST, 'http://192.168.1.240:18080');
    assert.equal(DEFAULT_SYSTEM_ONE_MODEL, 'vllm-d3:q4_k_m');

    assert.equal(resolveSummaryModel({}), 'gemma4:e2b');
    assert.equal(resolveTagModel({}), 'gemma4:e2b');
    assert.equal(resolveTagHost({}), 'http://127.0.0.1:11434');

    const defaultSysOne = resolveSystemOneConfig({});
    assert.equal(defaultSysOne.endpoint, 'http://192.168.1.240:18080');
    assert.equal(defaultSysOne.model, 'vllm-d3:q4_k_m');
    assert.equal(defaultSysOne.mode, 'auto');
    assert.equal(defaultSysOne.minApproveProb, 0.60);
    assert.equal(defaultSysOne.minGroundedProb, 0.50);

    assert.equal(resolveSummaryModel({ OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }), 'custom-sum:1b');
    assert.equal(resolveTagModel({ TAG_MODEL: 'custom-tag:2b', OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }), 'custom-tag:2b');
    assert.equal(resolveTagModel({ OLLAMA_SUMMARY_MODEL: 'custom-sum:1b' }), 'custom-sum:1b');
    assert.equal(resolveTagHost({ TAG_OLLAMA_HOST: 'http://10.0.0.5:11434/' }), 'http://10.0.0.5:11434');

    const overrideSysOne = resolveSystemOneConfig({
        SYSTEM_ONE_URL: 'http://10.10.10.1:18080/v1/systemone/',
        SYSTEM_ONE_MODEL: 'vllm-d3-flash',
        TAG_VERIFY_SYSTEM_ONE: 'true',
        TAG_SYSTEM_ONE_MIN_APPROVE: '0.85',
        TAG_SYSTEM_ONE_MIN_GROUNDED: '0.75'
    });
    assert.equal(overrideSysOne.endpoint, 'http://10.10.10.1:18080');
    assert.equal(overrideSysOne.model, 'vllm-d3-flash');
    assert.equal(overrideSysOne.mode, 'strict');
    assert.equal(overrideSysOne.minApproveProb, 0.85);
    assert.equal(overrideSysOne.minGroundedProb, 0.75);

    assert.equal(resolveSystemOneConfig({ TAG_VERIFY_SYSTEM_ONE: 'false' }).mode, 'off');
    assert.equal(resolveSystemOneConfig({ TAG_VERIFY_SYSTEM_ONE: 'off' }).mode, 'off');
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

    const sysOneOk = await probeSystemOne('http://192.168.1.240:18080', 'vllm-d3:q4_k_m', {
        fetchImpl: async (url) => {
            assert.equal(url, 'http://192.168.1.240:18080/v1/models');
            return jsonResponse({ data: [{ id: 'vllm-d3:q4_k_m' }] });
        }
    });
    assert.equal(sysOneOk.reachable, true);
    assert.equal(sysOneOk.hasModel, true);

    const sysOneDown = await probeSystemOne('http://192.168.1.240:18080', 'vllm-d3:q4_k_m', {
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
            endpoint: 'http://192.168.1.240:18080',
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
    assert.equal(calls[1].url, 'http://192.168.1.240:18080/v1/systemone');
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
        verifier: { enabled: true, endpoint: 'http://192.168.1.240:18080', model: 'vllm-d3:q4_k_m' },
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
        verifier: { enabled: true, endpoint: 'http://192.168.1.240:18080', model: 'vllm-d3:q4_k_m' },
        fetchImpl: alwaysDenyFetch
    });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.result, null);
    assert.equal(denied.attempts, 2);
    assert.equal(denied.verification.reason, 'classifier_denied');
});

test('verifyTagCandidateWithSystemOne fails closed on HTTP 500, low probabilities, and malformed responses', async () => {
    const httpErr = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: 'http://192.168.1.240:18080',
        fetchImpl: async () => jsonResponse({ error: 'boom' }, 500)
    });
    assert.equal(httpErr.approved, false);
    assert.equal(httpErr.reason, 'systemone_error');

    const lowGrounded = await verifyTagCandidateWithSystemOne({
        content: 'const x = 1;',
        fileName: 'a.js',
        summary: 'Defines x.',
        tags: ['const'],
        endpoint: 'http://192.168.1.240:18080',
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
        endpoint: 'http://192.168.1.240:18080',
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
        endpoint: 'http://192.168.1.240:18080',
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
        host: 'http://127.0.0.1:11434',
        model: 'gemma4:e2b',
        verifySystemOne: false,
        fetchImpl: async (_url, init) => {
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
        systemOneEndpoint: 'http://192.168.1.240:18080',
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
        systemOneEndpoint: 'http://192.168.1.240:18080',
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

test('buildHomelabTagQuery deduplicates latest-per-file, excludes umbrella homelab, prioritizes core repos, and parameterizes limit', () => {
    const allQuery = buildHomelabTagQuery({ limit: 50 });
    assert.match(allQuery.queryText, /DISTINCT ON \(b\.repository_id, b\.file_path\)/);
    assert.match(allQuery.queryText, /b\.summary !~ ' \\\[\[a-z0-9_\.\+-\]\+\(,\\s\*\[a-z0-9_\.\+-\]\+\)\+\\\]\$'/);
    assert.match(allQuery.queryText, /LIMIT \$3/);
    assert.ok(EXCLUDED_ALL_REPOS.includes('homelab'));
    assert.deepEqual(allQuery.params[0], EXCLUDED_ALL_REPOS);
    assert.deepEqual(allQuery.params[1], CORE_PRIORITY_REPOS);
    assert.equal(allQuery.params[2], 50);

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
    assert.match(formatted, / \[[a-z0-9_.+-]+(,\s*[a-z0-9_.+-]+)+\]$/);
    assert.doesNotMatch(formatted, /\n/);
});

after(async () => {
    await pool.end();
});
