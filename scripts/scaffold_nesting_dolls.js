#!/usr/bin/env node

/**
 * Scaffold nesting doll workflows for all active projects.
 * Creates close.md, continue.md, and commit.md (if project has own git remote).
 * Skips projects that already have up-to-date workflows (contain 'pg-git').
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MONOREPO_ROOT = path.resolve(__dirname, '../../..');
const PROJECTS_DIR = path.join(MONOREPO_ROOT, 'projects');
const PG_GIT_SYNC = 'node $(git rev-parse --show-toplevel)/projects/krusch-git/scripts/sync_to_pg.js';

// Active projects from env override or default workspace list
const DEFAULT_ACTIVE_PROJECTS = [
  'annotated', 'berean', 'caren', 'first-things-first', 'heyjb',
  'hivemind-companion-ext', 'home-ai', 'krusch-agentic-mcp',
  'krusch-infra-mcp', 'krusch', 'lightmind', 'money-machine',
  'perkins_snow_removal', 'pocket-lawyer', 'pocket-lawyer-marketing',
  'roughin-suite', 'signet', 'spark', 'krusch-sentinel-mcp'
];
const ACTIVE_PROJECTS = process.env.PROJECTS_LIST
  ? process.env.PROJECTS_LIST.split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_ACTIVE_PROJECTS;

// Already scaffolded
const SKIP = new Set(['pg-git', 'krusch-git', 'krusch-memory-mcp']);

export function sanitizeGitRemoteUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return parsed.href.replace(/\/$/, '');
  } catch {
    // Handle SCP-like SSH remotes (git@host:org/repo.git) by stripping embedded tokens if present
    return value.replace(/:\/\/[^/@\s]+@/, '://').replace(/^[^/@\s]+:[^/@\s]+@/, '');
  }
}

function hasOwnGitRemote(projPath) {
  try {
    if (!fs.existsSync(path.join(projPath, '.git'))) return null;
    const remote = execSync('git remote get-url origin 2>/dev/null', { cwd: projPath }).toString().trim();
    return sanitizeGitRemoteUrl(remote);
  } catch { return null; }
}

export const SCAFFOLD_MARKER = '<!-- krusch-git-scaffold:v1 -->';

function hasScaffoldSignature(content) {
  return content.includes(SCAFFOLD_MARKER) || content.includes('krusch-git') || content.includes('pg-git');
}

function isAlreadyUpdated(projPath) {
  const closePath = path.join(projPath, '.agent/workflows/close.md');
  if (!fs.existsSync(closePath)) return false;
  return hasScaffoldSignature(fs.readFileSync(closePath, 'utf-8'));
}

export function canWriteWorkflowFile(filePath, { force = false } = {}) {
  if (force || !fs.existsSync(filePath)) return { allowed: true, reason: 'missing_or_forced' };
  const existing = fs.readFileSync(filePath, 'utf-8');
  if (hasScaffoldSignature(existing)) {
    return { allowed: false, reason: 'already_scaffolded' };
  }
  return { allowed: false, reason: 'customized_existing' };
}

export function generateClose(name) {
  return `---
description: Pause ${name} and save semantic state
---
${SCAFFOLD_MARKER}

# /close — ${name}

## Steps

1. **Semantic Snapshot**:
   \`\`\`bash
   ${PG_GIT_SYNC} .
   \`\`\`

2. **Update GEMINI_INFLIGHT.md**:
   - Create or overwrite \`GEMINI_INFLIGHT.md\` in this project root.
   - Include Fragile files, concrete Next Steps, and any transient state.

3. **Log Activity**:
   - Execute \`krusch_context_write_state\` with \`category: 'activity'\`, \`author_id: 'agent'\` and content: \`[${name}] <description>\`.

4. **Save Steering Facts**:
   - Store any new patterns via \`mcp_nuggets-memory_remember\` with \`kind: 'project'\`, key prefixed \`${name}:\`.

5. **Summarize**: 
   > "Project state saved. See you next session."
`;
}

export function generateContinue(name) {
  return `---
description: Resume ${name} development with project-scoped context
---
${SCAFFOLD_MARKER}

# /continue — ${name}

## Steps

1. **Context Load (Project-Scoped)**:
   - Read \`GEMINI_INFLIGHT.md\` in this project root.
   - Query \`krusch_context_search_memory(category: 'activity', query: '${name}')\`.
   - Query \`krusch_context_search_memory(category: 'lessons', query: '${name}')\`.
   - Query \`krusch_context_nugget_nudges(kinds: ['project', 'user'], query: '${name}')\`.
   - **Zero-Trust**: Execute \`krusch_context_search_code(project: '${name}')\` to verify codebase state.

2. **Transient State Check**: Check \`GEMINI_INFLIGHT.md\` for any **Transient State** or **Fragile** blocks.

3. **Execution**: Generate \`task.md\` and begin work autonomously.
`;
}

export function generateCommit(name, remote) {
  return `---
description: Commit ${name} changes and push to GitHub
---
${SCAFFOLD_MARKER}

# /commit — ${name}

> ${name} has its own git remote (\`${remote}\`) separate from the homelab monorepo.

## Steps

// turbo-all

0. **Session close gate** — Run this project's \`/close\` if not already done.

1. Check current state:
\`\`\`bash
git status
git diff --stat
\`\`\`

2. Review the actual changes:
\`\`\`bash
git diff
\`\`\`

3. Summarize what changed and why.

4. Suggest a conventional commit message using \`type(scope): description\`.

5. Wait for user approval.

6. **Semantic Sync**: Update pg-git embeddings for this project.
\`\`\`bash
${PG_GIT_SYNC} .
\`\`\`

7. Stage, commit, and push:
\`\`\`bash
git add -A
git commit -m "<approved message>"
git push origin main
\`\`\`
`;
}

export function scaffoldProjectWorkflows(name, projPath, { force = false, remote = null } = {}) {
  const wfDir = path.join(projPath, '.agent/workflows');
  const closePath = path.join(wfDir, 'close.md');
  const continuePath = path.join(wfDir, 'continue.md');
  const commitPath = path.join(wfDir, 'commit.md');

  const closeCheck = canWriteWorkflowFile(closePath, { force });
  const continueCheck = canWriteWorkflowFile(continuePath, { force });

  if (!closeCheck.allowed && !continueCheck.allowed) {
    return { status: 'skipped', reason: closeCheck.reason === 'customized_existing' || continueCheck.reason === 'customized_existing' ? 'customized_existing' : 'already_scaffolded', written: [], preserved: ['close.md', 'continue.md'] };
  }

  const written = [];
  const preserved = [];
  fs.mkdirSync(wfDir, { recursive: true });

  if (closeCheck.allowed) {
    fs.writeFileSync(closePath, generateClose(name));
    written.push('close.md');
  } else {
    preserved.push('close.md');
  }

  if (continueCheck.allowed) {
    fs.writeFileSync(continuePath, generateContinue(name));
    written.push('continue.md');
  } else {
    preserved.push('continue.md');
  }

  if (remote) {
    const commitCheck = canWriteWorkflowFile(commitPath, { force });
    if (commitCheck.allowed) {
      fs.writeFileSync(commitPath, generateCommit(name, remote));
      written.push('commit.md');
    } else {
      preserved.push('commit.md');
    }
  }

  return { status: written.length > 0 ? 'written' : 'skipped', reason: written.length > 0 ? 'ok' : 'preserved', written, preserved };
}

function main(cliArgs = process.argv.slice(2)) {
  const force = cliArgs.includes('--force');
  let created = 0, skipped = 0;

  for (const name of ACTIVE_PROJECTS) {
    if (SKIP.has(name)) { skipped++; continue; }

    const projPath = path.join(PROJECTS_DIR, name);
    if (!fs.existsSync(projPath)) {
      console.log(`⏭️  ${name} — directory not found, skipping`);
      skipped++;
      continue;
    }

    if (!force && isAlreadyUpdated(projPath)) {
      console.log(`✅ ${name} — already up-to-date`);
      skipped++;
      continue;
    }

    const remote = hasOwnGitRemote(projPath);
    const res = scaffoldProjectWorkflows(name, projPath, { force, remote });
    if (res.status === 'skipped') {
      if (res.reason === 'customized_existing') {
        console.log(`🛡️  ${name} — preserved customized workflows (${res.preserved.join(', ')}); pass --force to overwrite`);
      } else {
        console.log(`✅ ${name} — already up-to-date`);
      }
      skipped++;
    } else {
      const preservedNote = res.preserved.length > 0 ? ` (preserved: ${res.preserved.join(', ')})` : '';
      console.log(`📦 ${name} — wrote ${res.written.join(' + ')}${remote ? ` (remote: ${remote})` : ' (monorepo)'}${preservedNote}`);
      created++;
    }
  }

  console.log(`\n✅ Done. Created: ${created}, Skipped: ${skipped}`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
