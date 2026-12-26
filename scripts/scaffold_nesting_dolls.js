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

function isAlreadyUpdated(projPath) {
  const closePath = path.join(projPath, '.agent/workflows/close.md');
  if (!fs.existsSync(closePath)) return false;
  return fs.readFileSync(closePath, 'utf-8').includes('pg-git');
}

function generateClose(name) {
  return `---
description: Pause ${name} and save semantic state
---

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

function generateContinue(name) {
  return `---
description: Resume ${name} development with project-scoped context
---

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

function generateCommit(name, remote) {
  return `---
description: Commit ${name} changes and push to GitHub
---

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

function main() {
  let created = 0, skipped = 0;

  for (const name of ACTIVE_PROJECTS) {
    if (SKIP.has(name)) { skipped++; continue; }
    
    const projPath = path.join(PROJECTS_DIR, name);
    if (!fs.existsSync(projPath)) {
      console.log(`⏭️  ${name} — directory not found, skipping`);
      skipped++;
      continue;
    }

    if (isAlreadyUpdated(projPath)) {
      console.log(`✅ ${name} — already up-to-date`);
      skipped++;
      continue;
    }

    const wfDir = path.join(projPath, '.agent/workflows');
    fs.mkdirSync(wfDir, { recursive: true });

    // Always create close + continue
    fs.writeFileSync(path.join(wfDir, 'close.md'), generateClose(name));
    fs.writeFileSync(path.join(wfDir, 'continue.md'), generateContinue(name));
    
    // Only create commit.md if project has own git remote
    const remote = hasOwnGitRemote(projPath);
    if (remote) {
      fs.writeFileSync(path.join(wfDir, 'commit.md'), generateCommit(name, remote));
      console.log(`📦 ${name} — close + continue + commit (remote: ${remote})`);
    } else {
      console.log(`📦 ${name} — close + continue (monorepo)`);
    }
    created++;
  }

  console.log(`\n✅ Done. Created: ${created}, Skipped: ${skipped}`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
