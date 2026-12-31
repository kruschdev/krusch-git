import { existsSync } from 'node:fs';
import pg from 'pg';
import { config } from '../config.js';
import { createMockDbPool } from './db-mock.js';

async function resolveCreatePgPool() {
    const siblingPgUrl = new URL('../../../lib/pg.js', import.meta.url);
    if (existsSync(siblingPgUrl)) {
        try {
            const mod = await import(siblingPgUrl.href);
            if (typeof mod.createPgPool === 'function') {
                return mod.createPgPool;
            }
        } catch {
            // Fall through to @krusch/toolkit/pg or standalone CI fallback
        }
    }
    try {
        const mod = await import('@krusch/toolkit/pg');
        if (typeof mod.createPgPool === 'function') {
            return mod.createPgPool;
        }
    } catch {
        // Standalone CI fallback when sibling toolkit is unavailable
    }
    return function standaloneCreatePgPool(dbCfg = {}, options = {}) {
        const PoolCtor = options.PoolClass || pg['Pool'];
        const directUrl = typeof dbCfg === 'string'
            ? dbCfg.trim()
            : String(dbCfg.url || dbCfg.connectionString || '').trim();
        const poolOpts = directUrl
            ? { connectionString: directUrl }
            : {
                host: dbCfg.host,
                port: dbCfg.port,
                database: dbCfg.database,
                user: dbCfg.user,
                password: dbCfg.password
            };
        const instance = Reflect.construct(PoolCtor, [{
            ...poolOpts,
            max: options.max ?? 15,
            connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
            idleTimeoutMillis: options.idleTimeoutMillis ?? 30000
        }]);
        instance.on('error', (err) => {
            if (options.logger?.error) {
                options.logger.error('Unexpected error on idle PostgreSQL client', err);
            } else {
                console.error('[krusch-git] PostgreSQL pool idle client error:', err.message);
            }
        });
        return {
            pool: instance,
            query: (sql, params) => instance.query(sql, params),
            close: () => instance.end()
        };
    };
}

const createPgPool = await resolveCreatePgPool();
const poolLogger = {
    info() {},
    debug() {},
    warn() {},
    error(_msg, err) {
        // Guard against uncaught idle client crashes (e.g. Postgres restart or network drops)
        console.error('[krusch-git] PostgreSQL pool idle client error:', err?.message || err);
    }
};

const { pool: rawPool } = createPgPool(
    {
        connectionString: config.db.connectionString || config.db.url,
        host: config.db.host,
        port: config.db.port,
        database: config.db.database,
        user: config.db.user,
        password: config.db.password
    },
    {
        serviceName: 'krusch-git',
        max: config.db.poolSize ?? 15,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        PoolClass: pg.Pool,
        logger: poolLogger
    }
);

const mockPool = createMockDbPool();
const isTestOrCi = process.env.NODE_ENV === 'test' || process.env.CI === 'true' || process.env.KRUSCH_EPHEMERAL === '1';
const initialMock = process.env.KRUSCH_EPHEMERAL === '1' || process.env.KRUSCH_GIT_MOCK_DB === '1';

function shouldFallbackToMockError(err, allowFallback, hasSucceededOnRealDb) {
    if (!allowFallback || hasSucceededOnRealDb || !err) return false;
    const code = String(err.code || '');
    const msg = String(err.message || '');
    return (
        code === '28P01' ||
        code === '28000' ||
        code === '3D000' ||
        code === 'ECONNREFUSED' ||
        code === 'ENOTFOUND' ||
        msg.includes('password authentication failed') ||
        msg.includes('ECONNREFUSED') ||
        /database\s+"[^"]+"\s+does not exist/i.test(msg)
    );
}

/**
 * Create a serialized startup backend selector that locks onto either `'real'` or `'mock'`
 * once the first startup probe resolves, preventing concurrent real -> mock races.
 */
export function createBackendSelector({
    rawPool: targetRawPool,
    mockPool: targetMockPool,
    allowMockFallback = isTestOrCi,
    startWithMock = false,
    warn = console.warn
}) {
    let resolvedBackend = startWithMock ? 'mock' : null;
    let backendInitPromise = null;
    let hasSucceededOnRealDb = false;

    async function runWithStartupLock(realOp, mockOp) {
        if (resolvedBackend === 'mock') {
            return mockOp();
        }
        if (resolvedBackend === 'real') {
            return realOp();
        }
        if (!backendInitPromise) {
            let resolveInit;
            backendInitPromise = new Promise((resolve) => {
                resolveInit = resolve;
            });
            try {
                const res = await realOp();
                hasSucceededOnRealDb = true;
                resolvedBackend = 'real';
                resolveInit('real');
                return res;
            } catch (err) {
                if (shouldFallbackToMockError(err, allowMockFallback, hasSucceededOnRealDb)) {
                    resolvedBackend = 'mock';
                    warn('[krusch-git] Falling back to in-memory mock DB at startup:', err?.code || err?.message || err);
                    resolveInit('mock');
                    return mockOp();
                }
                backendInitPromise = null;
                resolveInit(null);
                throw err;
            }
        }
        const backend = await backendInitPromise;
        if (backend === 'mock') {
            return mockOp();
        }
        if (backend === 'real') {
            return realOp();
        }
        return runWithStartupLock(realOp, mockOp);
    }

    return {
        query: (text, params) => runWithStartupLock(
            () => targetRawPool.query(text, params),
            () => targetMockPool.query(text, params)
        ),
        connect: () => runWithStartupLock(
            () => targetRawPool.connect(),
            () => targetMockPool.connect()
        ),
        getBackend: () => resolvedBackend
    };
}

const backendSelector = createBackendSelector({
    rawPool,
    mockPool,
    allowMockFallback: isTestOrCi,
    startWithMock: initialMock
});

export async function query(text, params) {
    return backendSelector.query(text, params);
}

export const pool = {
    query: (text, params) => backendSelector.query(text, params),
    connect: () => backendSelector.connect(),
    on: (...args) => rawPool.on(...args),
    end: async () => {
        await rawPool.end().catch(() => {});
    }
};

