import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import { fingerprintBinary } from './fingerprint.js';
import { parseBestMove, parseInfoLine } from './uci-parser.js';
import {
  EngineError,
  type ChessEngine,
  type EngineInfo,
  type SearchRequest,
  type SearchResult,
} from './engine.types.js';

export interface UciEngineOptions {
  path: string;
  threads: number;
  hashMb: number;
  multipv?: number;
}

export class UciEngine implements ChessEngine {
  info: EngineInfo = { name: 'unknown', fingerprint: 'unknown' };
  private child: ChildProcessWithoutNullStreams | null = null;
  private queue: string[] = [];
  private waiters: Array<{
    match: (line: string) => boolean;
    resolve: (line: string) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;

  constructor(private readonly options: UciEngineOptions) {}

  static async create(options: UciEngineOptions): Promise<UciEngine> {
    const engine = new UciEngine(options);
    await engine.start();
    return engine;
  }

  private async start(): Promise<void> {
    const child = spawn(this.options.path, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = child;
    child.stderr.on('data', () => {
      /* drain */
    });
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.onLine(line.trimEnd()));
    child.on('exit', () => {
      for (const w of this.waiters) w.reject(new EngineError('engine_crashed', 'Engine exited', true));
      this.waiters = [];
      this.child = null;
    });

    this.write('uci');
    await this.waitFor((l) => l === 'uciok', 5_000, 'uciok');
    let name = 'Stockfish';
    // name may have arrived before uciok; scan buffer is hard — re-read from last lines via a second uci
    this.write('uci');
    const named = await this.waitFor((l) => l.startsWith('id name ') || l === 'uciok', 5_000, 'id');
    if (named.startsWith('id name ')) name = named.slice('id name '.length).trim();
    if (named !== 'uciok') await this.waitFor((l) => l === 'uciok', 5_000, 'uciok');

    this.write(`setoption name Threads value ${this.options.threads}`);
    this.write(`setoption name Hash value ${this.options.hashMb}`);
    this.write(`setoption name MultiPV value ${this.options.multipv ?? 1}`);
    this.write('isready');
    await this.waitFor((l) => l === 'readyok', 5_000, 'readyok');

    const fingerprint = await fingerprintBinary(this.options.path);
    this.info = { name, fingerprint };
  }

  private onLine(line: string): void {
    this.queue.push(line);
    this.pump();
  }

  private pump(): void {
    while (this.waiters.length > 0 && this.queue.length > 0) {
      const line = this.queue[0]!;
      const waiter = this.waiters[0]!;
      if (waiter.match(line)) {
        this.queue.shift();
        this.waiters.shift();
        waiter.resolve(line);
      } else if (line.startsWith('info ') || line.startsWith('id ')) {
        // keep scanning; leave non-matching info for next waiter by consuming only when matched
        // If current waiter doesn't want this line, drop id/info noise for handshake waiters that look for uciok
        if (!waiter.match(line) && (line.startsWith('info ') || line.startsWith('id '))) {
          // stash: for search we need info lines — don't drop if waiter is search
          break;
        } else {
          break;
        }
      } else {
        this.queue.shift();
      }
    }
  }

  private waitFor(
    match: (line: string) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolveWrapped);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new EngineError('engine_timeout', `Timed out waiting for ${label}`, true));
      }, timeoutMs);
      const resolveWrapped = (line: string) => {
        clearTimeout(timer);
        resolve(line);
      };
      const rejectWrapped = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({ match, resolve: resolveWrapped, reject: rejectWrapped });
      this.pump();
    });
  }

  private write(cmd: string): void {
    if (!this.child || this.closed) throw new EngineError('engine_unavailable', 'Engine not running', false);
    this.child.stdin.write(`${cmd}\n`);
  }

  async newGame(): Promise<void> {
    this.write('ucinewgame');
    this.write('isready');
    await this.waitFor((l) => l === 'readyok', 5_000, 'readyok');
  }

  async search(req: SearchRequest): Promise<SearchResult> {
    for (const m of req.moves) {
      if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m)) {
        throw new EngineError('invalid_input', 'Invalid UCI move', false);
      }
    }
    const pos =
      req.startFen === null
        ? `position startpos${req.moves.length ? ` moves ${req.moves.join(' ')}` : ''}`
        : `position fen ${req.startFen}${req.moves.length ? ` moves ${req.moves.join(' ')}` : ''}`;
    this.write(pos);

    let last: SearchResult | null = null;
    const abort = () => {
      try {
        this.write('stop');
      } catch {
        /* ignore */
      }
    };
    const onAbort = () => abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });

    this.write(`go nodes ${req.nodes}`);

    const deadline = Date.now() + req.timeoutMs;
    try {
      while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        const line = await this.waitFor(
          (l) => l.startsWith('info ') || l.startsWith('bestmove '),
          remaining,
          'search',
        );
        if (line.startsWith('info ')) {
          const info = parseInfoLine(line);
          if (info && !info.bound && (info.multipv === undefined || info.multipv === 1)) {
            last = {
              score: { kind: info.kind, value: info.value },
              bestUci: info.pv[0] ?? null,
              pvUci: info.pv.slice(0, 6),
              depth: info.depth ?? null,
              nodes: null,
            };
          }
          continue;
        }
        const best = parseBestMove(line);
        if (!last) {
          last = {
            score: { kind: 'cp', value: 0 },
            bestUci: best,
            pvUci: best ? [best] : [],
            depth: null,
            nodes: null,
          };
        } else if (best) {
          last = { ...last, bestUci: best };
        }
        return last;
      }
      abort();
      throw new EngineError('engine_timeout', 'Search timed out', true);
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.write('quit');
    } catch {
      /* ignore */
    }
    const child = this.child;
    if (child) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 1_000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}
