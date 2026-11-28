// Fast drop-in replacement for makefun-diff 1.0.0.
//
// run(input) returns exactly the patch makefun-diff 1.0.0 returns for
// input { old, new }: the same line tokenisation (cut after every "\n", a
// trailing line without one kept as-is), the same edit script (common prefix,
// common suffix, then Myers's greedy search that keeps on each diagonal the
// path reaching furthest into the old text and prefers the deletion on a
// tie, with no edge pruning), and the same patch format (header line, hunks
// with 3 lines of context, deletions before insertions in each change run,
// "%" after a line that ends its text without a newline).
//
// Where the speed comes from: lines are interned to small integers once per
// case, so every equality test in the search is an integer compare; the
// Myers frontier lives in Int32Arrays instead of path objects, and the
// winning path is recorded as compact typed-array history (previous
// diagonal, move kind, frontier x per step) and walked back at the end.
// Nothing is cached between cases: all state is built inside run().

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) break;
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * The runs of the edit script of a[0..n) into b[0..m) (interned line ids):
 * [{ kind, count }] in order, kinds KEEP / DELETE / INSERT, following the
 * reference search exactly: for d = 0, 1, 2, ... and each diagonal
 * k = x - y, the furthest point reached is one old line past the best
 * (d-1)-point on k - 1 (a deletion) or one new line past the best
 * (d-1)-point on k + 1 (an insertion), whichever reaches further into the
 * old text, the deletion on a tie; a move past either end is no candidate;
 * then every run of equal lines is followed as far as it goes. The first
 * path to reach both ends is the script.
 */
function editRuns(a, b, n, m) {
  if (n === 0 && m === 0) return [];
  // History, one entry per (d, diagonal): the frontier x after the snake,
  // the index of the previous diagonal in row d - 1, and the move kind.
  // All rows live in three flat buffers that grow geometrically; rowStart[d]
  // is row d's offset in them, and row d holds d + 1 entries.
  let cap = 1 << 16;
  let histX = new Int32Array(cap);
  let histPrev = new Int32Array(cap);
  let histKind = new Uint8Array(cap);
  const rowStart = [0];
  const grow = (need) => {
    let ncap = cap;
    while (ncap < need) ncap *= 2;
    const nx = new Int32Array(ncap);
    nx.set(histX);
    const np = new Int32Array(ncap);
    np.set(histPrev);
    const nk = new Uint8Array(ncap);
    nk.set(histKind);
    histX = nx;
    histPrev = np;
    histKind = nk;
    cap = ncap;
  };
  // d = 0: just the opening snake on diagonal 0.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  histX[0] = x;
  histPrev[0] = -1;
  histKind[0] = KEEP;
  if (x >= n && x >= m) return x > 0 ? [{ kind: KEEP, count: x }] : [];
  let prevStart = 0;
  let finalD = -1;
  let finalIdx = -1;
  for (let d = 1; d <= n + m; d++) {
    const curStart = prevStart + d; // row d - 1 holds d entries
    if (curStart + d + 1 > cap) grow(curStart + d + 1);
    rowStart.push(curStart);
    // Diagonal k = -d + 2*i is stored at index i of the row.
    for (let i = 0; i <= d; i++) {
      const k = -d + 2 * i;
      // Deletion extends row d-1's diagonal k-1 (index i-1 there);
      // insertion extends row d-1's diagonal k+1 (index i there).
      const rmX = i > 0 ? histX[prevStart + i - 1] : -1;
      const addX = i < d ? histX[prevStart + i] : -1;
      const canRemove = rmX >= 0 && rmX < n;
      const canAdd = addX >= 0 && addX - (k + 1) < m;
      let kind;
      let fromIdx;
      let cx;
      if (canRemove && (!canAdd || rmX + 1 >= addX)) {
        kind = DELETE;
        fromIdx = i - 1;
        cx = rmX + 1;
      } else if (canAdd) {
        kind = INSERT;
        fromIdx = i;
        cx = addX;
      } else {
        histX[curStart + i] = -1;
        histPrev[curStart + i] = -1;
        histKind[curStart + i] = KEEP;
        continue;
      }
      // The snake: follow lines equal in both texts as far as they go.
      let y = cx - k;
      while (cx < n && y < m && a[cx] === b[y]) {
        cx++;
        y++;
      }
      histX[curStart + i] = cx;
      histPrev[curStart + i] = fromIdx;
      histKind[curStart + i] = kind;
      if (cx >= n && cx - k >= m) {
        finalD = d;
        finalIdx = i;
        break;
      }
    }
    if (finalD >= 0) break;
    prevStart = curStart;
  }
  if (finalD < 0) throw new Error('diff: the search ended without reaching both ends');
  // Walk the winning path back, collecting segments in reverse order.
  const rev = [];
  let idx = finalIdx;
  for (let d = finalD; d >= 1; d--) {
    const kind = histKind[rowStart[d] + idx];
    const fromIdx = histPrev[rowStart[d] + idx];
    const beforeX = kind === DELETE ? histX[rowStart[d - 1] + fromIdx] + 1 : histX[rowStart[d - 1] + fromIdx];
    const snake = histX[rowStart[d] + idx] - beforeX;
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(kind, 1);
    idx = fromIdx;
  }
  if (histX[0] > 0) rev.push(KEEP, histX[0]);
  // Reverse into forward order, merging consecutive runs of one kind.
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, and "%" on its own line when it had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aStr = splitLines(input.old);
  const bStr = splitLines(input.new);
  const n = aStr.length;
  const m = bStr.length;
  // Intern every line to a small integer id, shared by both texts.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const s = aStr[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const s = bStr[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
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
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (prefix + suffix < n || prefix + suffix < m) {
    const mid = editRuns(
      a.subarray(prefix, n - suffix),
      b.subarray(prefix, m - suffix),
      n - prefix - suffix,
      m - prefix - suffix,
    );
    for (const r of mid) runs.push(r);
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const CONTEXT = 3;
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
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
