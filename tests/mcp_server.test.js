import test, { after } from 'node:test';
import assert from 'node:assert';
import { server, main } from '../server/mcp.js';
import { pool } from '../db/pool.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

test('MCP Server: exposes canonical krusch_git_* tools and aliases pg_git_*', async () => {
    assert.strictEqual(typeof main, 'function', 'server/mcp.js must export main() for bin/cli.js entrypoint (GIT-01)');

    // Ensure krusch-git repository exists for hermetic CI environments
    let seededRepoId = null;
    const existingRepo = await pool.query(
        `SELECT id FROM repositories WHERE name IN ('krusch-git', 'pg-git', 'git') LIMIT 1`
    );
    if (existingRepo.rows.length === 0) {
        const ins = await pool.query(
            `INSERT INTO repositories (name, description) VALUES ('krusch-git', 'Hermetic CI repo') RETURNING id`
        );
        seededRepoId = ins.rows[0].id;
    }

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        { capabilities: {} }
    );
    await client.connect(clientTransport);

    try {
        // 1. Check tools list
        const { tools } = await client.listTools();
        assert.ok(Array.isArray(tools), 'tools should be an array');
        assert.strictEqual(tools.length, 7, 'Should advertise exactly 7 tools');

        const toolNames = tools.map(t => t.name).sort();
        const expected = [
            'krusch_git_dependency_graph',
            'krusch_git_file_symbols',
            'krusch_git_list_repos',
            'krusch_git_read_blob',
            'krusch_git_read_tree',
            'krusch_git_search_symbols',
            'krusch_git_semantic_search'
        ];
        assert.deepStrictEqual(toolNames, expected, 'All advertised tools must use krusch_git_* prefix');

        // 2 & 3. Call canonical tool and legacy aliased tool (pg_git_list_repos).
        // Retry briefly if concurrent test suites create/delete temporary repos in shared PG between calls.
        let resCanonical;
        let resLegacy;
        for (let attempt = 0; attempt < 4; attempt++) {
            resCanonical = await client.callTool({
                name: 'krusch_git_list_repos',
                arguments: {}
            });
            assert.ok(resCanonical.content && resCanonical.content.length > 0);
            assert.ok(!resCanonical.isError, 'Canonical tool call should succeed');

            resLegacy = await client.callTool({
                name: 'pg_git_list_repos',
                arguments: {}
            });
            assert.ok(resLegacy.content && resLegacy.content.length > 0);
            assert.ok(!resLegacy.isError, 'Legacy aliased tool call should succeed');

            if (resLegacy.content[0]?.text === resCanonical.content[0]?.text) break;
            if (attempt < 3) await new Promise(r => setTimeout(r, 25));
        }
        assert.deepStrictEqual(resLegacy.content, resCanonical.content, 'Alias should produce identical output');

        // 4. Test AGENTS.md calling convention with { repo, query } on search_symbols
        const resSymbols = await client.callTool({
            name: 'krusch_git_search_symbols',
            arguments: { repo: 'krusch-git', query: 'searchBlobs' }
        });
        assert.ok(resSymbols.content && resSymbols.content.length > 0);
        assert.ok(!resSymbols.isError, 'Symbol search with repo parameter should succeed');

        // 5. Test AGENTS.md calling convention with { repo, symbol } on dependency_graph
        const resDep = await client.callTool({
            name: 'krusch_git_dependency_graph',
            arguments: { repo: 'krusch-git', symbol: 'searchBlobs' }
        });
        assert.ok(resDep.content && resDep.content.length > 0);
        assert.ok(!resDep.isError, 'Dependency graph by symbol should succeed');

        // 6. Test AGENTS.md calling convention with { repo, file_path } on read_blob
        const resBlob = await client.callTool({
            name: 'krusch_git_read_blob',
            arguments: { repo: 'krusch-git', file_path: 'server/git-engine.js' }
        });
        assert.ok(resBlob.content && resBlob.content.length > 0);
        assert.ok(!resBlob.isError, 'Read blob by file_path should succeed');
        assert.ok(resBlob.content[0].text.includes('searchBlobs'), 'Blob text should contain searchBlobs');

        // 7. Test read_blob leading slash handling
        const resBlobSlash = await client.callTool({
            name: 'krusch_git_read_blob',
            arguments: { repo: 'krusch-git', file_path: '/server/git-engine.js' }
        });
        assert.ok(resBlobSlash.content && resBlobSlash.content.length > 0);
        assert.ok(!resBlobSlash.isError, 'Read blob with leading slash should succeed');
        assert.ok(resBlobSlash.content[0].text.includes('searchBlobs'));

        // 8. Test read_blob missing params rejection
        await assert.rejects(async () => {
            await client.callTool({
                name: 'krusch_git_read_blob',
                arguments: {}
            });
        }, /Either 'blob_id' or 'file_path' is required/);

        // 9. Test file_symbols missing params rejection
        await assert.rejects(async () => {
            await client.callTool({
                name: 'krusch_git_file_symbols',
                arguments: {}
            });
        }, /Either 'file_path' or 'blob_id' is required/);

        // 10. Test read_tree invalid non-numeric repository_id rejection
        await assert.rejects(async () => {
            await client.callTool({
                name: 'krusch_git_read_tree',
                arguments: { repository_id: 'not-a-number' }
            });
        }, /Either 'repo' \(name\) or 'repository_id' is required/);

        // 11. Test explicit unknown repo rejection instead of silent cross-repo fallback (GIT-07)
        await assert.rejects(async () => {
            await client.callTool({
                name: 'krusch_git_search_symbols',
                arguments: { repo: 'non-existent-repo-xyz-999', query: 'searchBlobs' }
            });
        }, /Repository 'non-existent-repo-xyz-999' not found/);

    } finally {
        await client.close();
        await server.close();
        if (seededRepoId) {
            await pool.query(`DELETE FROM repositories WHERE id = $1`, [seededRepoId]);
        }
    }
});

after(async () => {
    await pool.end();
});
