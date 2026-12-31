import crypto from 'crypto';

/**
 * Compute Git-compatible SHA-1 blob content hash.
 * @param {Buffer|string} buffer
 * @returns {string}
 */
export function hashContent(buffer) {
    const buf = Buffer.isBuffer(buffer)
        ? buffer
        : (ArrayBuffer.isView(buffer)
            ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
            : Buffer.from(String(buffer), 'utf8'));
    const header = `blob ${buf.length}\0`;
    return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

/**
 * Stream an entire open file handle to compute its exact Git SHA-1 while capturing
 * only the first `maxPrefixBytes` bytes in memory. Always streams the hash and
 * fails immediately if the file grows past `fileSize` or mismatches at EOF.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} fileSize
 * @param {number} maxPrefixBytes
 * @returns {Promise<{ prefix: Buffer, sha: string, totalBytes: number }>}
 */
export async function readPrefixAndHashHandle(handle, fileSize, maxPrefixBytes = 128 * 1024) {
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
        throw new TypeError(`fileSize must be a nonnegative safe integer (got ${fileSize})`);
    }
    if (!Number.isSafeInteger(maxPrefixBytes) || maxPrefixBytes < 0) {
        throw new TypeError(`maxPrefixBytes must be a nonnegative safe integer (got ${maxPrefixBytes})`);
    }

    const prefixChunks = [];
    let prefixLen = 0;
    let totalBytes = 0;
    const chunkSize = 64 * 1024;
    const scratch = Buffer.allocUnsafe(chunkSize);
    const hash = crypto.createHash('sha1').update(`blob ${fileSize}\0`);

    let offset = 0;
    while (true) {
        const { bytesRead } = await handle.read(scratch, 0, chunkSize, offset);
        if (bytesRead <= 0) break;
        const slice = scratch.subarray(0, bytesRead);
        totalBytes += bytesRead;
        if (totalBytes > fileSize) {
            throw new Error(`File grew while hashing (${fileSize} -> ${totalBytes})`);
        }
        offset += bytesRead;
        hash.update(slice);

        if (prefixLen < maxPrefixBytes) {
            const take = Math.min(bytesRead, maxPrefixBytes - prefixLen);
            prefixChunks.push(Buffer.from(slice.subarray(0, take)));
            prefixLen += take;
        }
    }

    if (totalBytes !== fileSize) {
        throw new Error(`File size changed while hashing (${fileSize} -> ${totalBytes})`);
    }

    const prefix = Buffer.concat(prefixChunks, prefixLen);
    return { prefix, sha: hash.digest('hex'), totalBytes };
}
