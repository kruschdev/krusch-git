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

async function main() {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const exec = promisify(execFile);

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

    const projectFlag = process.argv.find(a => a.startsWith('--project='));
    const singleProject = projectFlag ? projectFlag.split('=')[1]?.trim() : null;

    // Parse --parallel=N flag (default 3)
    const parallelFlag = process.argv.find(a => a.startsWith('--parallel='));
    const PARALLEL = Math.max(1, parseInt(parallelFlag?.split('=')[1] || '3', 10));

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
                    const { stdout, stderr } = await exec('node', [syncScript, task.path], {
                        timeout: 3600_000,
                        env: { ...process.env }
                    });
                    if (stdout) console.log(stdout);
                    if (stderr) console.error(stderr);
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

    let allTasks;
    if (singleProject) {
        const rootDirMatch = ROOT_DIRS.find(d => d.name === singleProject);
        allTasks = [rootDirMatch || { name: singleProject, path: path.join(HOMELAB_ROOT, singleProject) }];
    } else {
        // Union of explicit canonical projects + auto-discovered homelab projects
        const allProjectNames = Array.from(new Set([...PROJECTS, ...discoveredProjects])).sort();

        // Build unified task list and filter non-existent paths gracefully
        allTasks = [
            ...allProjectNames.map(p => ({ name: p, path: path.join(HOMELAB_ROOT, p) })),
            ...ROOT_DIRS.map(d => ({ name: d.name, path: d.path }))
        ];
    }

    allTasks = allTasks.filter(task => {
        if (fs.existsSync(task.path)) {
            return true;
        } else {
            console.log(`⚠️  Skipping missing project/directory: ${task.name} (${task.path})`);
            return false;
        }
    });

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
    console.log(`\n✅ Batch sync complete! (${results.success} succeeded, ${results.failed} failed)`);
    if (results.failed > 0) {
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error('Fatal:', err);
    process.exit(1);
});
