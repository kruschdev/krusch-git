import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load .env variables into process.env
dotenv.config({ path: join(__dirname, '.env'), quiet: true });

const configPath = join(__dirname, 'config.json');
let baseConfig = {};

try {
    if (fs.existsSync(configPath)) {
        baseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    }
} catch (e) {
    console.warn("Could not load config.json:", e.message);
}

function envOr(envKey, fileValue, defaultValue) {
    if (process.env[envKey] !== undefined && process.env[envKey] !== '') {
        return process.env[envKey];
    }
    if (fileValue !== undefined) {
        return fileValue;
    }
    return defaultValue;
}

function safeDecodeComponent(value, { strict = false } = {}) {
    if (!value) return undefined;
    try {
        return decodeURIComponent(value);
    } catch (err) {
        if (strict) throw err;
        return value;
    }
}

function parsePort(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const str = String(value).trim();
    if (!/^\d+$/.test(str)) return fallback;
    const num = Number(str);
    return num >= 1 && num <= 65535 ? num : fallback;
}

export function parseDatabaseUrl(urlStr, { strict = false } = {}) {
    try {
        const u = new URL(urlStr);
        const rawDb = u.pathname ? u.pathname.replace(/^\//, '') : '';
        return {
            host: u.hostname || undefined,
            port: u.port ? parsePort(u.port, undefined) : undefined,
            database: rawDb ? safeDecodeComponent(rawDb, { strict }) : undefined,
            user: u.username ? safeDecodeComponent(u.username, { strict }) : undefined,
            password: u.password ? safeDecodeComponent(u.password, { strict }) : undefined
        };
    } catch (err) {
        console.error('Invalid DATABASE_URL:', err.message);
        if (strict) {
            throw err;
        }
        return {};
    }
}

function isValidDbConnectionUrl(urlStr) {
    if (!urlStr) return false;
    try {
        const u = new URL(urlStr);
        if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
            return false;
        }
        if (u.port) {
            const p = parsePort(u.port, null);
            if (p === null) return false;
        }
        return true;
    } catch {
        return false;
    }
}

const rawDbUrl = process.env.DATABASE_URL || process.env.PG_CONNECTION_STRING;
const hasValidDbUrl = isValidDbConnectionUrl(rawDbUrl);
const dbUrlConfig = hasValidDbUrl ? parseDatabaseUrl(rawDbUrl) : {};

export const config = {
    ...baseConfig,
    server: {
        host: envOr('HOST', baseConfig.server?.host, '127.0.0.1'),
    port: parsePort(envOr('PORT', baseConfig.server?.port, 4890), 4890)
    },
    db: {
        connectionString: hasValidDbUrl ? rawDbUrl : undefined,
        host: dbUrlConfig.host || envOr('DB_HOST', baseConfig.db?.host, 'localhost'),
        port: dbUrlConfig.port !== undefined
            ? parsePort(dbUrlConfig.port, 5432)
            : parsePort(envOr('DB_PORT', baseConfig.db?.port, 5432), 5432),
        database: dbUrlConfig.database || envOr('DB_NAME', baseConfig.db?.database, 'kdcode'),
        user: dbUrlConfig.user || envOr('DB_USER', baseConfig.db?.user, undefined),
        password: dbUrlConfig.password || envOr('DB_PASSWORD', baseConfig.db?.password, undefined),
        poolSize: baseConfig.db?.poolSize || 10
    },
    ai: {
        embedModel: envOr('EMBED_MODEL', baseConfig.ai?.embedModel, 'snowflake-arctic-embed2'),
        ollamaUrl: envOr('OLLAMA_URL', baseConfig.ai?.ollamaUrl, 'http://localhost:11434')
    }
};

export function validateDbConfig(dbCfg = config.db) {
    if (!dbCfg.user) {
        throw new Error('Missing required DB_USER (or user in DATABASE_URL)');
    }
    if (!dbCfg.password) {
        throw new Error('Missing required DB_PASSWORD (or password in DATABASE_URL)');
    }
    return true;
}

export function updateConfig(newValues) {
    if (!newValues || typeof newValues !== 'object' || Array.isArray(newValues)) {
        throw new TypeError('newValues must be a plain object');
    }
    let diskConfig = { ...baseConfig };
    if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Existing config.json is not a JSON object');
        }
        diskConfig = parsed;
    }
    const nextConfig = { ...diskConfig };
    if (newValues.ai && typeof newValues.ai === 'object' && !Array.isArray(newValues.ai)) {
        nextConfig.ai = { ...(diskConfig.ai || {}), ...newValues.ai };
    }
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(nextConfig, null, 2), 'utf-8');
        fs.renameSync(tmpPath, configPath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) {
                fs.unlinkSync(tmpPath);
            }
        } catch (unlinkErr) {
            console.warn('Could not clean up temporary config file:', unlinkErr.message);
        }
        throw err;
    }
    baseConfig = nextConfig;
    if (nextConfig.ai) {
        if (!process.env.EMBED_MODEL && nextConfig.ai.embedModel !== undefined) {
            config.ai.embedModel = nextConfig.ai.embedModel;
        }
        if (!process.env.OLLAMA_URL && nextConfig.ai.ollamaUrl !== undefined) {
            config.ai.ollamaUrl = nextConfig.ai.ollamaUrl;
        }
    }
}

export default config;
