#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: krusch-git [options]\n\nStarts the krusch-git MCP server over stdio.\n\nOptions:\n  -h, --help     Show this help message\n  -v, --version  Show version number');
    process.exit(0);
}
if (args.includes('-v') || args.includes('--version')) {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    console.log(pkg.version);
    process.exit(0);
}

const nodeVersion = process.versions.node;
const majorVersion = parseInt(nodeVersion.split('.')[0], 10);
if (majorVersion < 22) {
    console.error(`\x1b[31m❌ Error: krusch-git requires Node.js >= 22.0.0.\x1b[0m`);
    console.error(`Current version: v${nodeVersion}. Please upgrade Node before running.`);
    process.exit(1);
}

const { main } = await import('../server/mcp.js');
main().catch(err => {
    console.error('[Fatal]', err);
    process.exit(1);
});
