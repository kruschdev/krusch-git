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

export async function runForNode(nodeConfig) {
    const sysOne = resolveSystemOneConfig();
    const tagModel = resolveTagModel();
    for (const repo of nodeConfig.repos) {
        console.log(`Starting ${repo} on ${nodeConfig.host} (model=${tagModel}, verify=${sysOne.mode})`);
        await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [scriptPath, `--project=${repo}`], {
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
            child.on('error', reject);
            child.on('close', (code, signal) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`generate_tags.js exited abnormally for ${repo} (code=${code}, signal=${signal || 'none'})`));
                }
            });
        });
        console.log(`Finished ${repo} on ${nodeConfig.host}`);
    }
}

async function main() {
    console.log('Starting parallel taggers...');
    await Promise.all(nodes.map(runForNode));
    console.log('All nodes finished!');
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main().catch((err) => {
        console.error('Fatal parallel_tagger error:', err);
        process.exit(1);
    });
}

