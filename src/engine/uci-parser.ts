export interface ParsedInfoScore {
  kind: 'cp' | 'mate';
  value: number;
  bound?: 'lowerbound' | 'upperbound';
  depth?: number;
  pv: string[];
  multipv?: number;
}

export function parseInfoLine(line: string): ParsedInfoScore | null {
  if (!line.startsWith('info ')) return null;
  const tokens = line.split(/\s+/);
  let kind: 'cp' | 'mate' | undefined;
  let value: number | undefined;
  let bound: 'lowerbound' | 'upperbound' | undefined;
  let depth: number | undefined;
  let multipv: number | undefined;
  const pv: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === 'score' && i + 2 < tokens.length) {
      const sk = tokens[i + 1];
      const sv = Number(tokens[i + 2]);
      if ((sk === 'cp' || sk === 'mate') && Number.isFinite(sv)) {
        kind = sk;
        value = sv;
        i += 2;
        if (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound') {
          bound = tokens[i + 1] as 'lowerbound' | 'upperbound';
          i += 1;
        }
      }
    } else if (t === 'depth' && i + 1 < tokens.length) {
      depth = Number(tokens[i + 1]);
      i += 1;
    } else if (t === 'multipv' && i + 1 < tokens.length) {
      multipv = Number(tokens[i + 1]);
      i += 1;
    } else if (t === 'pv') {
      for (let j = i + 1; j < tokens.length; j++) pv.push(tokens[j]!);
      break;
    }
  }
  if (!kind || value === undefined) return null;
  return { kind, value, bound, depth, multipv, pv };
}

export function parseBestMove(line: string): string | null {
  if (!line.startsWith('bestmove ')) return null;
  const parts = line.split(/\s+/);
  const move = parts[1];
  if (!move || move === '(none)') return null;
  return move;
}
