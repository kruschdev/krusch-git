import crypto from 'crypto';

/**
 * Compute Git-compatible SHA-1 blob content hash.
 * @param {Buffer|string} buffer
 * @returns {string}
 */
export function hashContent(buffer) {
    const header = `blob ${buffer.length}\0`;
    return crypto.createHash('sha1').update(header).update(buffer).digest('hex');
}

/**
 * Stream an entire open file handle to compute its exact Git SHA-1 while capturing
 * only the first `maxPrefixBytes` bytes in memory.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} fileSize
 * @param {number} maxPrefixBytes
 * @returns {Promise<{ prefix: Buffer, sha: string, totalBytes: number }>}
 */
export async function readPrefixAndHashHandle(handle, fileSize, maxPrefixBytes = 128 * 1024) {
    const prefixChunks = [];
    let prefixLen = 0;
    let totalBytes = 0;
    const chunkSize = 64 * 1024;
    const scratch = Buffer.allocUnsafe(chunkSize);
    const bodyChunks = [];
    const needStreaming = fileSize > maxPrefixBytes;
    const hash = needStreaming ? crypto.createHash('sha1').update(`blob ${fileSize}\0`) : null;

    let offset = 0;
    while (true) {
        const { bytesRead } = await handle.read(scratch, 0, chunkSize, offset);
        if (bytesRead <= 0) break;
        const slice = Buffer.from(scratch.subarray(0, bytesRead));
        totalBytes += bytesRead;
        offset += bytesRead;

        if (hash) {
            hash.update(slice);
        } else {
            bodyChunks.push(slice);
        }

        if (prefixLen < maxPrefixBytes) {
            const take = Math.min(bytesRead, maxPrefixBytes - prefixLen);
            prefixChunks.push(take === bytesRead ? slice : slice.subarray(0, take));
            prefixLen += take;
        }
    }

    const prefix = Buffer.concat(prefixChunks, prefixLen);
    let sha;
    if (hash) {
        if (totalBytes !== fileSize) {
            throw new Error(`File size changed while hashing (${fileSize} -> ${totalBytes})`);
        }
        sha = hash.digest('hex');
    } else {
        const fullBuf = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks, totalBytes);
        sha = hashContent(fullBuf);
    }

    return { prefix, sha, totalBytes };
}
