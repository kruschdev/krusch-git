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

function isStrictlyInsideRoot(rootDir, targetPath) {
    const rel = path.relative(rootDir, targetPath);
    return Boolean(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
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
    if (!isStrictlyInsideRoot(resolvedBase, resolvedTarget)) {
        throw new Error(`Project path escapes HOMELAB_ROOT: ${singleProject}`);
    }
    return { name: singleProject, path: resolvedTarget };
}

export async function validateProjectPathContainment(task, { homelabRoot = HOMELAB_ROOT, rootDirs = ROOT_DIRS } = {}) {
    if (!task || !task.name || !task.path) {
        throw new Error('Invalid project task');
    }
    const rootDirMatch = rootDirs.find((d) => d.name === task.name && path.resolve(d.path) === path.resolve(task.path));
    if (rootDirMatch) {
        const lst = await fs.promises.lstat(rootDirMatch.path);
        if (lst.isSymbolicLink()) {
            throw new Error(`Root allowlist directory cannot be a symlink: ${rootDirMatch.name} (${rootDirMatch.path})`);
        }
        if (!lst.isDirectory()) {
            throw new Error(`Root allowlist path is not a directory: ${rootDirMatch.name} (${rootDirMatch.path})`);
        }
        return { name: rootDirMatch.name, path: await fs.promises.realpath(rootDirMatch.path) };
    }
    const realRoot = await fs.promises.realpath(homelabRoot);
    const realTarget = await fs.promises.realpath(task.path);
    if (!isStrictlyInsideRoot(realRoot, realTarget)) {
        throw new Error(`Project path escapes HOMELAB_ROOT: ${task.name} (${task.path} -> ${realTarget})`);
    }
    const realStat = await fs.promises.stat(realTarget);
    if (!realStat.isDirectory()) {
        throw new Error(`Project path is not a directory: ${task.name} (${realTarget})`);
    }
    return { name: task.name, path: realTarget };
}

export async function resolveProjectTasks({
    singleProject = null,
    homelabRoot = HOMELAB_ROOT,
    rootDirs = ROOT_DIRS,
    canonicalProjects = PROJECTS,
    excludedScan = new Set()
} = {}) {
    if (singleProject) {
        const task = resolveSingleProjectTask(singleProject, { homelabRoot, rootDirs });
        if (!fs.existsSync(task.path)) {
            throw new Error(`Explicit target project not found: ${task.name} (${task.path})`);
        }
        const validated = await validateProjectPathContainment(task, { homelabRoot, rootDirs });
        return [validated];
    }

    let discoveredProjects = [];
    try {
        const entries = await fs.promises.readdir(homelabRoot, { withFileTypes: true });
        for (const entry of entries) {
            if ((entry.isDirectory() || entry.isSymbolicLink()) && !excludedScan.has(entry.name) && !entry.name.startsWith('.')) {
                discoveredProjects.push(entry.name);
            }
        }
    } catch (err) {
        console.error('[sync_all_projects] Failed to read HOMELAB_ROOT:', err);
        throw err;
    }

    const allProjectNames = Array.from(new Set([...canonicalProjects, ...discoveredProjects])).sort();
    const candidates = [
        ...allProjectNames.map(p => ({ name: p, path: path.join(homelabRoot, p) })),
        ...rootDirs.map(d => ({ name: d.name, path: d.path }))
    ];

    const tasksByRealPath = new Map();
    const seenRepoNames = new Map();
    const removeEntry = (entry) => {
        if (!entry) return;
        if (tasksByRealPath.get(entry.task.path) === entry) {
            tasksByRealPath.delete(entry.task.path);
        }
        if (seenRepoNames.get(entry.task.name) === entry) {
            seenRepoNames.delete(entry.task.name);
        }
    };
    const setEntry = (entry) => {
        tasksByRealPath.set(entry.task.path, entry);
        seenRepoNames.set(entry.task.name, entry);
    };

    for (const task of candidates) {
        let lst;
        try {
            lst = await fs.promises.lstat(task.path);
        } catch (err) {
            if (err.code === 'ENOENT') {
                console.log(`⚠️  Skipping missing project/directory: ${task.name} (${task.path})`);
                continue;
            }
            console.warn(`⚠️  Skipping unreadable project/directory ${task.name}: ${err.message}`);
            continue;
        }
        if (!lst) continue;
        const isSymlink = lst.isSymbolicLink();
        let validated;
        try {
            validated = await validateProjectPathContainment(task, { homelabRoot, rootDirs });
        } catch (err) {
            console.warn(`⚠️  Skipping unsafe project path ${task.name}: ${err.message}`);
            continue;
        }

        const existingByPath = tasksByRealPath.get(validated.path);
        const existingByName = seenRepoNames.get(validated.name);
        const isDifferentPathCollision = existingByName && existingByName.task.path !== validated.path;

        if (existingByPath) {
            if (!(existingByPath.isSymlink && !isSymlink)) {
                console.warn(`⚠️  Skipping duplicate project alias ${validated.name}: same canonical path as ${existingByPath.task.name} (${validated.path})`);
                continue;
            }
            if (isDifferentPathCollision) {
                if (!existingByName.isSymlink) {
                    throw new Error(`Repository name collision for "${validated.name}": distinct canonical paths ${existingByName.task.path} and ${validated.path}`);
                }
                console.warn(`⚠️  Skipping symlink alias ${existingByName.task.name} (${existingByName.task.path}) in favor of canonical directory ${validated.name} (${validated.path})`);
                removeEntry(existingByName);
            }
            console.warn(`⚠️  Skipping symlink alias ${existingByPath.task.name} in favor of canonical directory ${validated.name} (${validated.path})`);
            removeEntry(existingByPath);
            setEntry({ task: validated, isSymlink: false });
            continue;
        }

        if (isDifferentPathCollision) {
            if (existingByName.isSymlink && !isSymlink) {
                console.warn(`⚠️  Skipping symlink alias ${existingByName.task.name} (${existingByName.task.path}) in favor of canonical directory ${validated.name} (${validated.path})`);
                removeEntry(existingByName);
            } else if (!existingByName.isSymlink && isSymlink) {
                console.warn(`⚠️  Skipping symlink alias ${validated.name} (${validated.path}) due to repository name collision with canonical directory ${existingByName.task.name} (${existingByName.task.path})`);
                continue;
            } else {
                throw new Error(`Repository name collision for "${validated.name}": distinct canonical paths ${existingByName.task.path} and ${validated.path}`);
            }
        }

        setEntry({ task: validated, isSymlink });
    }
    return Array.from(tasksByRealPath.values(), (entry) => entry.task);
}

export function runSyncScriptStreaming(syncScript, targetPath, { spawnImpl, timeoutMs = 3600_000, env = process.env, repoName = null } = {}) {
    const args = [syncScript, targetPath];
    const childEnv = { ...env };
    if (repoName !== null && repoName !== undefined) {
        const trimmedRepo = String(repoName).trim();
        if (!trimmedRepo || trimmedRepo === '.' || trimmedRepo === '..' || !VALID_PROJECT_RE.test(trimmedRepo)) {
            return Promise.reject(new Error(`Invalid repoName value "${trimmedRepo}": must match /^[a-zA-Z0-9._-]+$/ and not be "." or ".."`));
        }
        args.push(`--repo-name=${trimmedRepo}`);
        childEnv.REPO_NAME = trimmedRepo;
    } else {
        delete childEnv.REPO_NAME;
    }
    return new Promise((resolve, reject) => {
        const child = spawnImpl(process.execPath, args, {
            stdio: 'inherit',
            env: childEnv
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
                        env: process.env,
                        repoName: task.name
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
    try {
        allTasks = await resolveProjectTasks({
            singleProject,
            homelabRoot: HOMELAB_ROOT,
            rootDirs: ROOT_DIRS,
            canonicalProjects: PROJECTS,
            excludedScan: EXCLUDED_SCAN
        });
    } catch (err) {
        console.error(`❌ ${err.message}`);
        if (singleProject) {
            process.exit(1);
        }
        throw err;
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
