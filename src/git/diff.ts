/**
 * Line diff (Myers' algorithm) for the change markers in the editor gutter.
 */

/** A run of lines that differ: `orig*` in the old text, `mod*` in the new. 0-based. */
export interface Hunk {
  origStart: number;
  origCount: number;
  modStart: number;
  modCount: number;
}

/** Past this many inserted + deleted lines the middle is reported as one hunk. */
const MAX_EDITS = 1000;

export function diffLines(a: string[], b: string[]): Hunk[] {
  // Most edits touch a small part of a file: strip what is the same at both ends.
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) return [{ origStart: start, origCount: n, modStart: start, modCount: m }];

  // Compare numbers, not strings.
  const ids = new Map<string, number>();
  const idOf = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    return id;
  };
  const x = new Int32Array(n);
  const y = new Int32Array(m);
  for (let i = 0; i < n; i++) x[i] = idOf(a[start + i]);
  for (let j = 0; j < m; j++) y[j] = idOf(b[start + j]);

  const whole: Hunk[] = [{ origStart: start, origCount: n, modStart: start, modCount: m }];
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  let v: Int32Array = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) {
        i++;
        j++;
      }
      v[offset + k] = i;
      if (i >= n && j >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return whole;

  // Walk back through the saved rows, collecting the edits.
  const hunks: Hunk[] = [];
  let i = n;
  let j = m;
  const add = (oi: number, oc: number, mi: number, mc: number): void => {
    const last = hunks[hunks.length - 1];
    // Edits arrive back to front; merge ones that touch.
    if (last && oi + oc === last.origStart - start && mi + mc === last.modStart - start) {
      last.origStart -= oc;
      last.origCount += oc;
      last.modStart -= mc;
      last.modCount += mc;
    } else {
      hunks.push({ origStart: start + oi, origCount: oc, modStart: start + mi, modCount: mc });
    }
  };
  for (let d = found; d > 0; d--) {
    v = trace[d];
    const k = i - j;
    const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevI = v[offset + prevK];
    const prevJ = prevI - prevK;
    if (down) add(prevI, 0, prevJ, 1);
    else add(prevI, 1, prevJ, 0);
    i = prevI;
    j = prevJ;
  }
  return hunks.reverse();
}
