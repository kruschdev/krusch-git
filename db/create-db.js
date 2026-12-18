import pg from 'pg';
import { config } from '../config.js';

const { Client } = pg;
async function main() {
    const client = new Client({
        host: config.db.host,
        port: config.db.port,
        database: 'postgres', // Connect to default DB to create the new one
        user: config.db.user,
        password: config.db.password
    });
    try {
        const dbName = String(config.db.database || '');
        if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(dbName)) {
            throw new Error(`Unsafe PostgreSQL database identifier: ${JSON.stringify(dbName).slice(0, 80)}`);
        }
        await client.connect();
        await client.query(`CREATE DATABASE "${dbName}"`);
        console.log(`Database ${dbName} created successfully.`);
    } catch(err) {
        if(err.code === '42P04') {
            console.log("Database pg_git already exists.");
        } else {
            console.error("Failed to create DB:", err);
        }
    } finally {
        await client.end();
    }
}
main();
