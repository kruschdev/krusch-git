#!/usr/bin/env node

/**
 * Batch sync all active homelab projects into pg-git's kruschdb.blobs.
 * Each project gets its own repository entry for project-scoped search.
 * 
 * Usage: node scripts/sync_all_projects.js
 */

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { query, pool } from '../db/pool.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Active projects to sync (matching AGENTS.md project listing)
const PROJECTS = [
    'annotated',
    'agent-toolkit-for-aws',
    'berean',
    'caren',
    'first-things-first',
    'g-krusch',
    'heyjb',
    'hivemind-companion-ext',
    'home-ai',
    'jean-sre',
    'krusch-agentic-mcp',
    'krusch-biz',
    'krusch-bizlaw',
    'krusch-context-mcp',
    'krusch-frontend-mcp',
    'krusch-fs',
    'krusch-gateway-mcp',
    'krusch-infra-mcp',
    'krusch',
    'krusch-git',
    'krusch-law',
    'krusch-nexus',
    'krusch-cascade-router',
    'card-game-context',
    'lightmind',
    'money-machine',
    'perkins_snow_removal',
    'pocket-lawyer',
    'pocket-lawyer-marketing',
    'roughin-suite',
    'signet',
    'spark',
];

// Also sync root-level dirs (relative to monorepo root)
const MONOREPO_ROOT = path.resolve(__dirname, '../../..');
const ROOT_DIRS = [
    { name: 'scripts', path: path.join(MONOREPO_ROOT, 'scripts') },
    { name: 'lib', path: path.join(MONOREPO_ROOT, 'lib') },
    { name: 'lib-py', path: path.join(MONOREPO_ROOT, 'lib-py') },
    { name: '.agent', path: path.join(MONOREPO_ROOT, '.agent') },
];

const HOMELAB_ROOT = path.join(MONOREPO_ROOT, 'projects');
const VALID_PROJECT_RE = /^[a-zA-Z0-9._-]+$/;

export function parseSyncAllArgs(argv = process.argv.slice(2)) {
    let singleProject = null;
    const projectFlag = argv.find((a) => a === '--project' || a.startsWith('--project='));
    if (projectFlag !== undefined) {
        if (projectFlag === '--project') {
            const idx = argv.indexOf('--project');
            singleProject = argv[idx + 1] ?? '';
        } else {
            singleProject = projectFlag.slice('--project='.length);
        }
        singleProject = String(singleProject).trim();
        if (!singleProject || singleProject === '.' || singleProject === '..' || !VALID_PROJECT_RE.test(singleProject)) {
            throw new Error(`Invalid --project value "${singleProject}": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."`);
        }
    }

    let parallel = 3;
    const parallelFlag = argv.find((a) => a === '--parallel' || a.startsWith('--parallel='));
    if (parallelFlag !== undefined) {
        const rawParallel = parallelFlag === '--parallel'
            ? (argv[argv.indexOf('--parallel') + 1] ?? '')
            : parallelFlag.slice('--parallel='.length);
        const trimmed = String(rawParallel).trim();
        if (!/^\d+$/.test(trimmed)) {
            throw new Error(`Invalid --parallel value "${trimmed}": expected a positive safe integer >= 1`);
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
            throw new Error(`Invalid --parallel value "${trimmed}": expected a positive safe integer >= 1`);
        }
        parallel = parsed;
    }

    return { singleProject, parallel };
}

export function resolveSingleProjectTask(singleProject, { homelabRoot = HOMELAB_ROOT, rootDirs = ROOT_DIRS } = {}) {
    if (!singleProject || singleProject === '.' || singleProject === '..' || !VALID_PROJECT_RE.test(singleProject)) {
        throw new Error(`Invalid --project value "${singleProject || ''}"`);
    }
    const rootDirMatch = rootDirs.find((d) => d.name === singleProject);
    if (rootDirMatch) {
        return rootDirMatch;
    }
    const resolvedBase = path.resolve(homelabRoot);
    const resolvedTarget = path.resolve(resolvedBase, singleProject);
    const rel = path.relative(resolvedBase, resolvedTarget);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        throw new Error(`Project path escapes HOMELAB_ROOT: ${singleProject}`);
    }
    return { name: singleProject, path: resolvedTarget };
}

export function runSyncScriptStreaming(syncScript, targetPath, { spawnImpl, timeoutMs = 3600_000, env = process.env } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawnImpl(process.execPath, [syncScript, targetPath], {
            stdio: 'inherit',
            env: { ...env }
        });
        let timedOut = false;
        let killTimer = null;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            killTimer = setTimeout(() => {
                try {
                    child.kill('SIGKILL');
                } catch (killErr) {
                    console.warn(`[sync_all_projects] SIGKILL failed for ${targetPath}: ${killErr.message}`);
                }
            }, 5_000);
            killTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();

        const clearTimers = () => {
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
        };

        child.on('error', (err) => {
            clearTimers();
            reject(err);
        });
        child.on('close', (code, signal) => {
            clearTimers();
            if (timedOut) {
                return reject(new Error(`sync_to_pg.js timed out after ${timeoutMs}ms for ${targetPath}`));
            }
            if (code === 0) resolve();
            else reject(new Error(`sync_to_pg.js exited with code ${code} (signal=${signal || 'none'})`));
        });
    });
}

async function main() {
    const { spawn } = await import('child_process');
    const syncScript = path.join(__dirname, 'sync_to_pg.js');

    if (process.argv.includes('--help') || process.argv.includes('-h')) {
        console.log(`
Usage: node scripts/sync_all_projects.js [options]

Options:
  --project=<name>  Sync only a specific project (e.g. --project=compass-concierge)
  --parallel=<N>    Concurrent project syncs (default: 3)
  --help, -h        Show this help message

Environment Variables:
  SKIP_LLM_SUMMARY  Set to 'true' to disable Ollama LLM summary generation
  DATABASE_URL      PostgreSQL connection URL
`);
        process.exit(0);
    }

    let parsedArgs;
    try {
        parsedArgs = parseSyncAllArgs(process.argv.slice(2));
    } catch (argErr) {
        console.error(`❌ ${argErr.message}`);
        process.exit(1);
    }
    const { singleProject, parallel: PARALLEL } = parsedArgs;

    console.log(`=== Batch Sync: ${singleProject ? `Project [${singleProject}]` : 'All Active Projects'} (parallel=${PARALLEL}) ===\n`);

    /**
     * Run sync tasks with concurrency limit.
     * @param {{ name: string, path: string }[]} tasks
     */
    async function syncWithConcurrency(tasks) {
        const results = { success: 0, failed: 0 };
        const executing = new Set();

        for (const task of tasks) {
            const run = (async () => {
                try {
                    console.log(`\n📦 Syncing: ${task.name}`);
                    await runSyncScriptStreaming(syncScript, task.path, {
                        spawnImpl: spawn,
                        timeoutMs: 3600_000,
                        env: process.env
                    });
                    results.success++;
                } catch (err) {
                    console.error(`❌ Failed to sync ${task.name}: ${err.message}`);
                    results.failed++;
                }
            })();

            executing.add(run);
            run.finally(() => executing.delete(run));

            if (executing.size >= PARALLEL) {
                await Promise.race(executing);
            }
        }
        await Promise.all(executing);
        return results;
    }

    // Excluded from automatic discovery to prevent massive third-party scanning bloat
    const EXCLUDED_SCAN = new Set([
        'archive', 'reference', 'vllm', 'vllm-hermes', 'TheAgentCompany',
        'BitNet', 'NeoVertex1', 'tabbyAPI', 'sandbox', 'scratchpad', 'scratch',
        'node_modules', '.git', 'logs', 'dist', 'build',
        'Brain3', 'searxng', 'dbos-worker', 'LEANN'
    ]);

    let allTasks;
    if (singleProject) {
        let task;
        try {
            task = resolveSingleProjectTask(singleProject);
        } catch (err) {
            console.error(`❌ ${err.message}`);
            process.exit(1);
        }
        if (!fs.existsSync(task.path)) {
            console.error(`❌ Explicit target project not found: ${task.name} (${task.path})`);
            process.exit(1);
        }
        allTasks = [task];
    } else {
        // Discover all active project directories in HOMELAB_ROOT
        let discoveredProjects = [];
        try {
            const entries = await fs.promises.readdir(HOMELAB_ROOT, { withFileTypes: true });
            for (const entry of entries) {
                if ((entry.isDirectory() || entry.isSymbolicLink()) && !EXCLUDED_SCAN.has(entry.name) && !entry.name.startsWith('.')) {
                    discoveredProjects.push(entry.name);
                }
            }
        } catch (err) {
            console.error('[sync_all_projects] Failed to read HOMELAB_ROOT:', err);
            throw err;
        }

        // Union of explicit canonical projects + auto-discovered homelab projects
        const allProjectNames = Array.from(new Set([...PROJECTS, ...discoveredProjects])).sort();

        // Build unified task list and filter non-existent paths gracefully
        allTasks = [
            ...allProjectNames.map(p => ({ name: p, path: path.join(HOMELAB_ROOT, p) })),
            ...ROOT_DIRS.map(d => ({ name: d.name, path: d.path }))
        ].filter(task => {
            if (fs.existsSync(task.path)) {
                return true;
            }
            console.log(`⚠️  Skipping missing project/directory: ${task.name} (${task.path})`);
            return false;
        });
    }

    const results = await syncWithConcurrency(allTasks);

    // Summary
    const res = await query(`
        SELECT r.name as project, count(b.id) as blobs, count(b.embedding) as embedded
        FROM repositories r
        LEFT JOIN blobs b ON b.repository_id = r.id
        GROUP BY r.name
        ORDER BY blobs DESC
    `);

    console.log('\n=== Sync Summary ===');
    console.log('Project'.padEnd(30) + 'Blobs'.padStart(8) + 'Embedded'.padStart(10));
    console.log('-'.repeat(48));
    for (const row of res.rows) {
        console.log(row.project.padEnd(30) + String(row.blobs).padStart(8) + String(row.embedded).padStart(10));
    }

    await pool.end();
    if (results.failed > 0) {
        console.error(`\n⚠ Batch sync finished with errors (${results.success} succeeded, ${results.failed} failed)`);
        process.exitCode = 1;
    } else {
        console.log(`\n✅ Batch sync complete! (${results.success} succeeded, ${results.failed} failed)`);
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch(err => {
        console.error('Fatal:', err);
        process.exit(1);
    });
}
