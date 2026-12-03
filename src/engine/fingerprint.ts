import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** First 12 hex chars of SHA-256 of the engine binary (or a stable label for fakes). */
export async function fingerprintBinary(path: string): Promise<string> {
  try {
    const buf = await readFile(path);
    return createHash('sha256').update(buf).digest('hex').slice(0, 12);
  } catch {
    return createHash('sha256').update(`path:${path}`).digest('hex').slice(0, 12);
  }
}

export function profileKey(parts: {
  fingerprint: string;
  engineName: string;
  nodes: number;
  threads: number;
  hashMb: number;
  multipv: number;
}): string {
  const safeName = parts.engineName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return `${safeName}@${parts.fingerprint}:n${parts.nodes}:t${parts.threads}:h${parts.hashMb}:mpv${parts.multipv}`;
}
