export interface EngineInfo {
  name: string;
  fingerprint: string;
}

export interface SearchRequest {
  startFen: string | null;
  moves: string[];
  nodes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SearchResult {
  score: { kind: 'cp'; value: number } | { kind: 'mate'; value: number };
  bestUci: string | null;
  pvUci: string[];
  depth: number | null;
  nodes: number | null;
}

export interface ChessEngine {
  readonly info: EngineInfo;
  newGame(): Promise<void>;
  search(req: SearchRequest): Promise<SearchResult>;
  close(): Promise<void>;
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'EngineError';
  }
}
