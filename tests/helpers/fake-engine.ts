import { createHash } from 'node:crypto';

import type {
  ChessEngine,
  EngineInfo,
  SearchRequest,
  SearchResult,
} from '../../src/engine/engine.types.js';
import { EngineError } from '../../src/engine/engine.types.js';

export class FakeEngine implements ChessEngine {
  info: EngineInfo;
  readonly calls: SearchRequest[] = [];
  crashAt: number | null = null;
  hangAt: number | null = null;
  delayMs = 0;
  unavailable = false;
  private searchCount = 0;
  private gates = new Map<number, { promise: Promise<void>; release: () => void }>();

  constructor(name = 'FakeStockfish', fingerprint = 'fake00000001') {
    this.info = { name, fingerprint };
  }

  /** Pause when the Nth search (1-based) starts; resolve via releaseGate. */
  gate(ply: number): { wait: Promise<void>; release: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gates.set(ply, { promise, release });
    return { wait: promise, release };
  }

  async newGame(): Promise<void> {
    if (this.unavailable) throw new EngineError('engine_unavailable', 'Unavailable', false);
  }

  async search(req: SearchRequest): Promise<SearchResult> {
    if (this.unavailable) throw new EngineError('engine_unavailable', 'Unavailable', false);
    this.searchCount += 1;
    this.calls.push(req);
    const gate = this.gates.get(this.searchCount);
    if (gate) await gate.promise;
    if (this.hangAt === this.searchCount) {
      await new Promise(() => {
        /* hang forever unless aborted */
      });
    }
    if (this.crashAt === this.searchCount) {
      throw new EngineError('engine_crashed', 'Injected crash', true);
    }
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (req.signal?.aborted) throw new EngineError('aborted', 'Aborted', false);

    const key = `${req.startFen ?? 'startpos'} ${req.moves.join(' ')}`;
    const hash = createHash('sha256').update(key).digest();
    const cp = (hash[0]! - 128) * 4;
    const bestFrom = req.moves.length % 2 === 0 ? 'e2e4' : 'e7e5';
    return {
      score: { kind: 'cp', value: cp },
      bestUci: bestFrom,
      pvUci: [bestFrom],
      depth: 12,
      nodes: req.nodes,
    };
  }

  async close(): Promise<void> {
    /* no-op */
  }
}
