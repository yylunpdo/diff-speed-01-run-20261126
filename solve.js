// diff-speed: a fast drop-in for makefun-diff 1.0.0.
//
// The same answer as the reference on every input, by the same rule:
// common prefix, then common suffix, then Myers's greedy search with the
// deletion tie-break, no edge pruning, full snakes, and the same patch
// grammar (see the kit's baselines/makefun-diff/vendor/makefun-diff/index.js).
//
// What is faster here is the machinery, not the rule:
//   - lines are interned to small integer ids once per case, so every
//     comparison in the search is one integer compare, not a string compare;
//   - the search keeps its furthest-x per diagonal in one reused flat
//     Int32Array (level d at offset d*(d+1)/2), grown as needed, instead of
//     allocating a linked path object per (d, k) step the way the reference
//     does, and the (d, k) loop is split into its three zones so the middle
//     diagonals take no i-bounds checks;
//   - the patch is built from the backtracked runs with plain array pushes.
// No work is shared between cases: each case is interned and searched alone.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** Reused flat snapshot store for the Myers search (grown as needed). */
let snapBuf = new Int32Array(1 << 20);
let snapCap = 1 << 20;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(parts.length);
  let w = 0;
  for (let i = 0; i < last; i++) lines[w++] = parts[i] + '\n';
  if (parts[last] !== '') lines[w++] = parts[last];
  lines.length = w;
  return lines;
}

/**
 * The edit runs of A into B ([kind, count], kind KEEP/DEL/INS), by the
 * reference's greedy Myers: for d = 0, 1, ... and each diagonal k, the
 * furthest x is the deletion from k - 1 or the insertion from k + 1,
 * whichever reaches further into A, the deletion when both reach one point,
 * and a move past either text's end is no candidate; from there the path
 * follows every line equal in both as far as it goes. The first path to
 * reach both ends is the script.
 */
function myersRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0 && m === 0) return [];

  // Flat snapshot store: level d occupies flat[d*(d+1)/2 .. +d]. One buffer,
  // reused across cases and grown as needed; every slot is written before it
  // is read within a run, so reuse needs no clearing. Growth copies the
  // snapshots written so far.
  let S = snapBuf;
  const ensure = (last) => {
    if (last < snapCap) return;
    let cap = snapCap;
    while (cap <= last) cap *= 2;
    const nb = new Int32Array(cap);
    nb.set(S);
    snapBuf = nb;
    snapCap = cap;
    S = nb;
  };

  // d = 0: the snake from the origin.
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) { x++; y++; }
  S[0] = x;
  if (x >= n && y >= m) return [[KEEP, x]];

  let D = -1;
  let kEnd = 0;
  outer: for (let d = 1; d <= n + m; d++) {
    const offP = (d - 1) * d / 2;
    const offC = d * (d + 1) / 2;
    ensure(offC + d);
    // k = -d: insertion only.
    {
      let xu = S[offP];
      if (xu < 0 || xu + d > m) xu = -1;
      if (xu >= 0) {
        let xx = xu;
        let yy = xx + d;
        while (xx < n && yy < m && A[xx] === B[yy]) { xx++; yy++; }
        S[offC] = xx;
        if (xx >= n && yy >= m) { D = d; kEnd = -d; break outer; }
      } else S[offC] = -1;
    }
    // Middle diagonals: both predecessors, no i-bounds checks.
    for (let k = -d + 2, i = 1; i < d; k += 2, i++) {
      let xd = S[offP + i - 1] + 1;
      if (xd === 0 || xd > n) xd = -1;
      let xu = S[offP + i];
      if (xu < 0 || xu - k > m) xu = -1;
      let xx = xd >= xu ? xd : xu;
      let yy = xx - k;
      while (xx < n && yy < m && A[xx] === B[yy]) { xx++; yy++; }
      S[offC + i] = xx;
      if (xx >= n && yy >= m) { D = d; kEnd = k; break outer; }
    }
    // k = d: deletion only.
    {
      let xd = S[offP + d - 1] + 1;
      if (xd === 0 || xd > n) xd = -1;
      if (xd >= 0) {
        let xx = xd;
        let yy = xx - d;
        while (xx < n && yy < m && A[xx] === B[yy]) { xx++; yy++; }
        S[offC + d] = xx;
        if (xx >= n && yy >= m) { D = d; kEnd = d; break outer; }
      } else S[offC + d] = -1;
    }
  }
  if (D < 0) throw new Error('diff: the search ended without reaching both ends');

  // Backtrack from (D, kEnd), rebuilding the runs in reverse.
  const rev = [];
  let k = kEnd;
  let xx = n;
  for (let d = D; d >= 1; d--) {
    const offP = (d - 1) * d / 2;
    const i = (k + d) >> 1;
    let xd = -1;
    if (i > 0) {
      xd = S[offP + i - 1] + 1;
      if (xd === 0 || xd > n) xd = -1;
    }
    let xu = -1;
    if (i < d) {
      xu = S[offP + i];
      if (xu < 0 || xu - k > m) xu = -1;
    }
    let step;
    let xMid;
    let kPrev;
    if (xd >= xu) { step = DEL; xMid = xd; kPrev = k - 1; }
    else { step = INS; xMid = xu; kPrev = k + 1; }
    const snake = xx - xMid;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([step, 1]);
    xx = S[offP + ((kPrev + d - 1) >> 1)];
    k = kPrev;
  }
  if (xx > 0) rev.push([KEEP, xx]);
  rev.reverse();

  // Merge runs of one kind that touch.
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input: { old, new } -> the patch string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const aStr = tokenize(input.old);
  const bStr = tokenize(input.new);
  const n = aStr.length;
  const m = bStr.length;

  // Identical texts are the header alone: no search to run.
  if (input.old === input.new) {
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  // Intern both texts' lines to ids in one map, so old and new share ids.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  let next = 0;
  for (let i = 0; i < n; i++) {
    const s = aStr[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const s = bStr[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DEL) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * 3 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aStr[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aStr[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bStr[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aStr[at]));
  }
  return out.join('');
}
