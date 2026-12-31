/**
 * @module llm-queue
 * Priority queue for Ollama fleet inference requests.
 * Prevents homelab fleet from being overwhelmed by batch tasks while prioritizing real-time agents.
 */

import { config } from '../config.js';

export const PRIORITY = {
    CRITICAL: 0, // Real-time UI / active IDE session
    HIGH: 1,     // Interactive agent
    MEDIUM: 2,   // Background agent processing
    LOW: 3       // Bulk embeddings / offline tasks
};

function normalizeEndpointList(input) {
    const rawItems = Array.isArray(input) ? input : [input];
    const out = [];
    const seen = new Set();
    for (const item of rawItems) {
        if (item === null || item === undefined) continue;
        for (const part of String(item).split(',')) {
            const clean = part.trim().replace(/\/+$/, '');
            if (clean && !seen.has(clean)) {
                seen.add(clean);
                out.push(clean);
            }
        }
    }
    return out;
}

export class PriorityQueue {
    constructor(concurrencyOrOptions = 3) {
        if (typeof concurrencyOrOptions === 'object' && concurrencyOrOptions !== null) {
            const eps = normalizeEndpointList(concurrencyOrOptions.endpoints);
            this.endpoints = eps.length > 0 ? eps : this.initEndpoints();
            const hasPerNode = concurrencyOrOptions.concurrencyPerNode !== undefined && concurrencyOrOptions.concurrencyPerNode !== null;
            const rawPerNode = hasPerNode ? Number(concurrencyOrOptions.concurrencyPerNode) : NaN;
            const rawConc = concurrencyOrOptions.concurrency !== undefined && concurrencyOrOptions.concurrency !== null
                ? Number(concurrencyOrOptions.concurrency)
                : NaN;

            if (hasPerNode && Number.isFinite(rawPerNode) && rawPerNode > 0) {
                this.concurrencyPerNode = Math.max(1, Math.trunc(rawPerNode));
                this.strictConcurrency = true;
                const maxTotal = this.concurrencyPerNode * Math.max(1, this.endpoints.length);
                this.concurrency = Number.isFinite(rawConc) && rawConc > 0
                    ? Math.min(Math.max(1, Math.trunc(rawConc)), maxTotal)
                    : maxTotal;
            } else {
                const eff = Math.max(1, Number.isFinite(rawConc) && rawConc > 0 ? Math.trunc(rawConc) : 1);
                this.concurrency = eff;
                this.concurrencyPerNode = null;
                this.strictConcurrency = false;
            }
        } else {
            const rawConc = Number(concurrencyOrOptions);
            this.concurrency = Math.max(1, Number.isFinite(rawConc) && rawConc > 0 ? Math.trunc(rawConc) : 3);
            this.endpoints = this.initEndpoints();
            this.concurrencyPerNode = null;
            this.strictConcurrency = false;
        }
        this.active = 0;
        this.seq = 0;
        this.queue = [];
        this.rrIndex = 0;
        /** @type {Map<string, { successes: number, failures: number, lastFailAt: number }>} */
        this.stats = new Map();
        /** @type {Map<string, number>} */
        this.endpointActive = new Map();
        this.slotWaiters = [];
        this.COOLDOWN_MS = 30_000; // Skip failed endpoints for 30s
        for (const ep of this.endpoints) {
            this.stats.set(ep, { successes: 0, failures: 0, lastFailAt: 0 });
            this.endpointActive.set(ep, 0);
        }
    }

    initEndpoints() {
        // Multi-Family GPU Fleet Policy:
        // Dedicated local OLLAMA_EMBED_HOST (default 127.0.0.1:11434) serves snowflake-arctic-embed2 embeddings.
        if (process.env.OLLAMA_NODES) {
            const nodes = normalizeEndpointList(process.env.OLLAMA_NODES);
            if (nodes.length > 0) return nodes;
        }
        const rawPrimary = (
            process.env.OLLAMA_EMBED_HOST ||
            process.env.OLLAMA_URL ||
            config?.ai?.ollamaUrl ||
            'http://127.0.0.1:11434'
        );
        const parsed = normalizeEndpointList(rawPrimary);
        return parsed.length > 0 ? parsed : ['http://127.0.0.1:11434'];
    }

    /**
     * Get the next endpoint, preferring healthy ones (circuit breaker).
     * Falls back to round-robin if all endpoints are in cooldown.
     * @returns {string}
     */
    getNextEndpoint() {
        const now = Date.now();
        // Try up to endpoints.length times to find a healthy one
        for (let i = 0; i < this.endpoints.length; i++) {
            const idx = (this.rrIndex + i) % this.endpoints.length;
            const ep = this.endpoints[idx];
            const stat = this.stats.get(ep);
            if (!stat || (now - stat.lastFailAt) > this.COOLDOWN_MS) {
                this.rrIndex = (idx + 1) % this.endpoints.length;
                return ep;
            }
        }
        // All in cooldown — fall back to plain round-robin
        const ep = this.endpoints[this.rrIndex];
        this.rrIndex = (this.rrIndex + 1) % this.endpoints.length;
        return ep;
    }

    tryAcquireEndpoint(excludeSet = null) {
        const now = Date.now();
        const limit = this.concurrencyPerNode ?? Infinity;
        const canUse = (ep) => {
            if (excludeSet && excludeSet.has(ep)) return false;
            return (this.endpointActive.get(ep) || 0) < limit;
        };

        // Pass 1: healthy endpoint with free per-node capacity
        for (let i = 0; i < this.endpoints.length; i++) {
            const idx = (this.rrIndex + i) % this.endpoints.length;
            const ep = this.endpoints[idx];
            const stat = this.stats.get(ep);
            const healthy = !stat || (now - stat.lastFailAt) > this.COOLDOWN_MS;
            if (healthy && canUse(ep)) {
                this.rrIndex = (idx + 1) % this.endpoints.length;
                this.endpointActive.set(ep, (this.endpointActive.get(ep) || 0) + 1);
                return ep;
            }
        }
        // Pass 2: any non-excluded endpoint (even in cooldown) with free per-node capacity
        for (let i = 0; i < this.endpoints.length; i++) {
            const idx = (this.rrIndex + i) % this.endpoints.length;
            const ep = this.endpoints[idx];
            if (canUse(ep)) {
                this.rrIndex = (idx + 1) % this.endpoints.length;
                this.endpointActive.set(ep, (this.endpointActive.get(ep) || 0) + 1);
                return ep;
            }
        }
        return null;
    }

    releaseEndpoint(endpoint) {
        if (!endpoint) return;
        const cur = this.endpointActive.get(endpoint) || 0;
        this.endpointActive.set(endpoint, Math.max(0, cur - 1));
        for (const wake of this.slotWaiters.splice(0)) {
            wake();
        }
    }

    waitForEndpointSlot() {
        return new Promise((resolve) => {
            this.slotWaiters.push(resolve);
        });
    }

    /** Record a success for an endpoint. */
    recordSuccess(endpoint) {
        const s = this.stats.get(endpoint);
        if (s) { s.successes++; s.lastFailAt = 0; }
    }

    /** Record a failure for an endpoint (triggers cooldown). */
    recordFailure(endpoint) {
        const s = this.stats.get(endpoint);
        if (s) { s.failures++; s.lastFailAt = Date.now(); }
    }

    /**
     * Get fleet health stats for logging/observability.
     * @returns {{ endpoint: string, successes: number, failures: number, healthy: boolean }[]}
     */
    health() {
        const now = Date.now();
        return this.endpoints.map(ep => {
            const s = this.stats.get(ep) || { successes: 0, failures: 0, lastFailAt: 0 };
            return { endpoint: ep, successes: s.successes, failures: s.failures, healthy: (now - s.lastFailAt) > this.COOLDOWN_MS };
        });
    }

    /**
     * Enqueue a task to run against an Ollama endpoint.
     * @param {function(string): Promise<any>} taskFn - The async function to run, receives endpoint URL.
     * @param {number} priority - Lower number = higher priority.
     */
    enqueue(taskFn, priority = PRIORITY.MEDIUM) {
        return new Promise((resolve, reject) => {
            const taskId = Math.random().toString(36).substring(2, 9);
            const queuedAt = Date.now();
            const seq = ++this.seq;
            if (priority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] 📥 Enqueued task ${taskId} (Priority: ${priority}, Active: ${this.active}, Pending: ${this.queue.length})`);
            }
            
            this.queue.push({ taskFn, priority, resolve, reject, taskId, queuedAt, seq });
            // Re-sort queue so lowest priority number is first, with FIFO tie-breaking
            this.queue.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
            this.process();
        });
    }

    async process() {
        if (this.queue.length === 0) return;
        
        const nextItem = this.queue[0];
        // Allow CRITICAL/HIGH tasks to bypass normal concurrency limit by 1 unless strictConcurrency is set
        const effectiveConcurrency = (!this.strictConcurrency && nextItem.priority <= PRIORITY.HIGH)
            ? this.concurrency + 1
            : this.concurrency;
        
        if (this.active >= effectiveConcurrency) return;

        let initialEndpoint = null;
        if (this.concurrencyPerNode !== null) {
            initialEndpoint = this.tryAcquireEndpoint();
            if (!initialEndpoint) return;
        }
        
        try {
            this.active++;
            const item = this.queue.shift();
            
            if (item.priority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] 🚀 Starting task ${item.taskId} (Priority: ${item.priority}, Wait time: ${Date.now() - item.queuedAt}ms)`);
            }
            
            let attempts = 0;
            const maxAttempts = this.endpoints.length;
            let success = false;
            let lastErr = null;
            const triedEndpoints = new Set();
            let currentEndpoint = initialEndpoint;
            
            while (attempts < maxAttempts && !success) {
                if (!currentEndpoint) {
                    if (this.concurrencyPerNode !== null) {
                        while (!currentEndpoint) {
                            currentEndpoint = this.tryAcquireEndpoint(triedEndpoints);
                            if (!currentEndpoint) {
                                await this.waitForEndpointSlot();
                            }
                        }
                    } else {
                        currentEndpoint = this.getNextEndpoint();
                    }
                }
                const endpoint = currentEndpoint;
                currentEndpoint = null;
                triedEndpoints.add(endpoint);
                try {
                    const result = await item.taskFn(endpoint);
                    this.recordSuccess(endpoint);
                    item.resolve(result);
                    success = true;
                } catch (err) {
                    this.recordFailure(endpoint);
                    const errMsg = err?.message ?? String(err);
                    // Only log the first failure per endpoint to reduce noise
                    const stat = this.stats.get(endpoint);
                    if (stat && stat.failures <= 3) {
                        const retrySuffix = attempts + 1 < maxAttempts ? ' Retrying...' : '';
                        console.warn(`[OllamaQueue] Endpoint ${endpoint} failed: ${errMsg}.${retrySuffix}`);
                    }
                    lastErr = err;
                    attempts++;
                } finally {
                    if (this.concurrencyPerNode !== null) {
                        this.releaseEndpoint(endpoint);
                    }
                }
            }
            
            if (!success) {
                const lastErrMsg = lastErr?.message ?? String(lastErr);
                item.reject(new Error(`[OllamaQueue] All fleet nodes failed. Last error: ${lastErrMsg}`));
            }
            
            if (item.priority <= PRIORITY.HIGH) {
                console.error(`[OllamaQueue] ✅ Completed task ${item.taskId} (Success: ${success}, Total time: ${Date.now() - item.queuedAt}ms)`);
            }
        } finally {
            this.active--;
            // Automatically process the next task
            this.process();
        }
    }
}

export { PriorityQueue as OllamaQueue };

// Default concurrency allows 3 parallel requests (e.g. 1 per fleet node)
export const ollamaQueue = new PriorityQueue(
    process.env.OLLAMA_MAX_CONCURRENCY
        ? Math.max(1, parseInt(process.env.OLLAMA_MAX_CONCURRENCY, 10) || 3)
        : 3
);

