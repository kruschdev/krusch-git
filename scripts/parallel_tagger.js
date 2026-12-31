import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolveTagModel, resolveTagHost, resolveSystemOneConfig } from '../config/ollama.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'generate_tags.js');

const ALL_EXTERNAL_REPOS = [
    'langchainjs', 'ai', 'typescript-sdk', 'mcp-servers', 'mastra', 'langgraphjs',
    'openai-node', 'generative-ai-js', 'LlamaIndexTS', 'voltagent', 'langchain', 'agent-framework',
    'ai-agents-for-beginners', 'goose-repo', 'generative-ai', 'openai-cookbook', 'beeai-framework', 'GenAI_Agents'
];

// INV-GIT-05: Multi-GPU Fleet Topology specialization:
// Default to local Ollama (127.0.0.1:11434) or TAG_OLLAMA_HOST for gemma4:e2b (TAG_MODEL)
// to prevent VRAM thrashing on secondary compute nodes,
// unless additional tag hosts are explicitly provided via TAG_EXTRA_OLLAMA_HOSTS.
function buildNodes() {
    const primaryHost = resolveTagHost();
    const extraHosts = String(process.env.TAG_EXTRA_OLLAMA_HOSTS || '')
        .split(',')
        .map(s => s.trim().replace(/\/+$/, ''))
        .filter(Boolean);

    const activeHosts = [primaryHost, ...extraHosts];
    return activeHosts.map((host, idx) => ({
        host,
        repos: ALL_EXTERNAL_REPOS.filter((_, rIdx) => rIdx % activeHosts.length === idx)
    }));
}

export const NODES = buildNodes();
const nodes = NODES;

function signalLiveChildren(activeChildren, signal = 'SIGTERM') {
    for (const child of activeChildren) {
        if (!child || child.killed) continue;
        try {
            child.kill(signal);
        } catch (err) {
            if (err?.code !== 'ESRCH') {
                console.warn(`[parallel_tagger] Failed sending ${signal} to child pid=${child.pid}: ${err.message}`);
            }
        }
    }
}

export async function runForNode(nodeConfig, { activeChildren = new Set(), signal = null, spawnImpl = spawn, scriptPathOverride = scriptPath } = {}) {
    const sysOne = resolveSystemOneConfig();
    const tagModel = resolveTagModel();
    for (const repo of nodeConfig.repos) {
        if (signal?.aborted) {
            break;
        }
        console.log(`Starting ${repo} on ${nodeConfig.host} (model=${tagModel}, verify=${sysOne.mode})`);
        await new Promise((resolve, reject) => {
            const child = spawnImpl(process.execPath, [scriptPathOverride, `--project=${repo}`], {
                env: {
                    ...process.env,
                    TAG_OLLAMA_HOST: nodeConfig.host,
                    TAG_CONCURRENCY: process.env.TAG_CONCURRENCY || '2',
                    TAG_MODEL: tagModel,
                    SYSTEM_ONE_URL: process.env.SYSTEM_ONE_URL || sysOne.endpoint,
                    SYSTEM_ONE_MODEL: process.env.SYSTEM_ONE_MODEL || sysOne.model,
                    TAG_VERIFY_SYSTEM_ONE: process.env.TAG_VERIFY_SYSTEM_ONE ?? sysOne.mode
                },
                stdio: ['ignore', 'inherit', 'inherit']
            });
            activeChildren.add(child);
            const cleanup = () => {
                activeChildren.delete(child);
            };
            child.on('error', (err) => {
                cleanup();
                reject(err);
            });
            child.on('close', (code, exitSignal) => {
                cleanup();
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`generate_tags.js exited abnormally for ${repo} (code=${code}, signal=${exitSignal || 'none'})`));
                }
            });
        });
        console.log(`Finished ${repo} on ${nodeConfig.host}`);
    }
}

export async function runParallelTaggers(nodeConfigs = nodes, { spawnImpl = spawn, scriptPathOverride = scriptPath, processRef = process } = {}) {
    const activeChildren = new Set();
    const abortController = new AbortController();
    let firstError = null;
    let receivedSignal = null;

    const handleTerminationSignal = (sig) => {
        if (!receivedSignal) receivedSignal = sig;
        if (!abortController.signal.aborted) {
            abortController.abort(new Error(`Received ${sig}`));
        }
        signalLiveChildren(activeChildren, 'SIGTERM');
    };

    const onSigTerm = () => handleTerminationSignal('SIGTERM');
    const onSigInt = () => handleTerminationSignal('SIGINT');
    processRef.on('SIGTERM', onSigTerm);
    processRef.on('SIGINT', onSigInt);

    try {
        const tasks = nodeConfigs.map((cfg) =>
            runForNode(cfg, {
                activeChildren,
                signal: abortController.signal,
                spawnImpl,
                scriptPathOverride
            }).catch((err) => {
                if (!firstError) {
                    firstError = err;
                }
                if (!abortController.signal.aborted) {
                    abortController.abort(err);
                }
                signalLiveChildren(activeChildren, 'SIGTERM');
                throw err;
            })
        );

        await Promise.allSettled(tasks);
    } finally {
        processRef.off('SIGTERM', onSigTerm);
        processRef.off('SIGINT', onSigInt);
    }

    if (receivedSignal) {
        throw new Error(`parallel_tagger terminated by ${receivedSignal}`);
    }
    if (firstError) {
        throw firstError;
    }
}

async function main() {
    console.log('Starting parallel taggers...');
    await runParallelTaggers(nodes);
    console.log('All nodes finished!');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch((err) => {
        console.error('Fatal parallel_tagger error:', err);
        process.exit(1);
    });
}

