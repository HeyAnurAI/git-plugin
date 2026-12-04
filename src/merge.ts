/**
 * Anur's merge for Markdown, as git's merge driver: a doc is merged section by
 * section, so two people adding or editing different sections never clash, even
 * where git would see both changes at the same line. Only a section both changed
 * goes through git's own line merge. Anything it can't be sure of returns null,
 * and git's own merge does the whole file instead: never worse than git's.
 */

/**
 * A doc's part: the text before the first heading (path []), or one heading with its body.
 * `id` is its heading line ("2:Name"), `up` its parent's; `key` matches it across versions.
 */
type Block = { path: string[]; level: number; text: string; id: string; up: string; key: string };

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const MARKER = /^(<{7}|={7}|>{7}|\|{7})(\s|$)/m;

/** A doc split at its headings, outside code and front matter; null when it can't be. */
export function blocksOf(text: string): Block[] | null {
  if (MARKER.test(text)) return null;
  const lines = text.split(/(?<=\n)/);
  const blocks: Block[] = [{ path: [], level: 0, text: "", id: "", up: "", key: "" }];
  const stack: { level: number; name: string }[] = [];
  let fence: string | null = null;
  let inFront = lines[0]?.trimEnd() === "---";
  for (const [i, line] of lines.entries()) {
    const bare = line.replace(/\r?\n$/, "");
    if (inFront) {
      (blocks.at(-1) as Block).text += line;
      if (i > 0 && /^(---|\.\.\.)\s*$/.test(bare)) inFront = false;
      continue;
    }
    const f = FENCE.exec(bare);
    if (f) {
      const mark = f[1] ?? "";
      if (fence === null) fence = mark[0] ?? "`";
      else if (mark[0] === fence) fence = null;
    }
    const h = fence === null && !f ? HEADING.exec(bare) : null;
    if (h) {
      const level = (h[1] ?? "").length;
      while (stack.length && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
      const name = (h[2] ?? "").trim();
      const up = stack.at(-1);
      stack.push({ level, name });
      blocks.push({
        path: stack.map((s) => s.name),
        level,
        text: line,
        id: `${String(level)}:${name}`,
        up: up ? `${String(up.level)}:${up.name}` : "",
        key: "",
      });
    } else (blocks.at(-1) as Block).text += line;
  }
  return blocks;
}

const keyOf = (b: Block) => b.key;

/**
 * Each section's key: its heading line where that line is unique in every version, so a
 * section found under a new parent (a heading added above it) is still the same one;
 * else its path, as a heading such as "Notes" under several parents needs.
 */
function keyAll(versions: Block[][]) {
  const many = new Set<string>();
  for (const list of versions) {
    const seen = new Set<string>();
    for (const x of list) {
      if (seen.has(x.id)) many.add(x.id);
      seen.add(x.id);
    }
  }
  for (const list of versions)
    for (const x of list)
      x.key = x.id === "" ? "" : many.has(x.id) ? `p:${x.path.join("\u0000")}` : `h:${x.id}`;
}

/** Whether `child` sits somewhere under `parent`. */
const under = (child: Block, parent: Block) =>
  child.path.length > parent.path.length && parent.path.every((name, i) => child.path[i] === name);

/** A section both sides changed, merged line by line; conflicts counts the clashes left. */
export type LineMerge = (
  base: string,
  ours: string,
  theirs: string,
) => { text: string; conflicts: number };

/**
 * The three versions merged by section. Null when git's own merge should do it:
 * a version it can't split, a heading twice in one place, both sides moving
 * sections differently, or a result whose sections don't land where they belong.
 */
export function mergeDoc(
  base: string,
  ours: string,
  theirs: string,
  lineMerge: LineMerge,
): { text: string; conflicts: number } | null {
  const [b, o, t] = [blocksOf(base), blocksOf(ours), blocksOf(theirs)];
  if (!b || !o || !t) return null;
  keyAll([b, o, t]);
  const maps = [b, o, t].map((list) => new Map(list.map((x) => [keyOf(x), x])));
  const [bm, om, tm] = maps as [Map<string, Block>, Map<string, Block>, Map<string, Block>];
  // The same heading twice under one parent: which is which can't be told.
  if (bm.size !== b.length || om.size !== o.length || tm.size !== t.length) return null;

  // Order: ours, unless only theirs moved sections they share with the base.
  const shared = (list: Block[], other: Map<string, Block>) =>
    list.map(keyOf).filter((k) => other.has(k));
  const sameOrder = (x: string[], y: string[]) =>
    x.length === y.length && x.every((k, i) => k === y[i]);
  const oKeys = shared(o, bm).filter((k) => tm.has(k));
  const tKeys = shared(t, bm).filter((k) => om.has(k));
  const bKeys = b.map(keyOf).filter((k) => om.has(k) && tm.has(k));
  let order: Block[];
  if (sameOrder(oKeys, bKeys)) order = sameOrder(tKeys, bKeys) ? [...o] : reordered(o, t);
  else if (sameOrder(tKeys, bKeys) || sameOrder(tKeys, oKeys)) order = [...o];
  else return null;

  // Theirs' new sections, and ones ours removed that theirs changed, after the section before them in theirs.
  let conflicts = 0;
  const out: { key: string; block: Block }[] = order.map((x) => ({ key: keyOf(x), block: x }));
  const tAt = new Map(t.map((x, i) => [keyOf(x), i]));
  let prev: string | null = null;
  for (const x of t) {
    const k = keyOf(x);
    if (om.has(k)) {
      prev = k;
      continue;
    }
    // Ours removed it: gone if theirs left it as it was, else kept, to be settled as a conflict.
    if (bm.get(k)?.text === x.text) continue;
    let at = prev === null ? 0 : out.findIndex((e) => e.key === prev) + 1;
    if (prev !== null && at === 0) return null;
    // A sibling or higher goes after what only ours put under the one before it, or theirs
    // put before it; a child goes right after it.
    const before = prev === null ? undefined : (tm.get(prev) ?? om.get(prev));
    const here = tAt.get(k) ?? 0;
    if (before && !under(x, before))
      while (at < out.length) {
        const next = out[at] as { key: string; block: Block };
        const theirsAt = tAt.get(next.key);
        if (!under(next.block, before) || (theirsAt !== undefined && theirsAt > here)) break;
        at++;
      }
    out.splice(at, 0, { key: k, block: x });
    prev = k;
  }

  // Each section's text: whichever side changed it, or a line merge where both did.
  const kept: { key: string; text: string }[] = [];
  const keep = (key: string, text: string) => {
    kept.push({ key, text });
  };
  for (const { key, block } of out) {
    const [bx, ox, tx] = [bm.get(key), om.get(key), tm.get(key)];
    if (ox && tx) {
      if (ox.text === tx.text) keep(key, ox.text);
      else if (bx && ox.text === bx.text) keep(key, tx.text);
      else if (bx && tx.text === bx.text) keep(key, ox.text);
      else {
        const m = lineMerge(bx?.text ?? "", ox.text, tx.text);
        conflicts += m.conflicts;
        keep(key, m.text);
      }
    } else if (ox && !tx) {
      // Theirs deleted it: gone, unless ours changed it since.
      if (!bx) keep(key, ox.text);
      else if (ox.text !== bx.text) {
        const m = lineMerge(bx.text, ox.text, "");
        conflicts += m.conflicts;
        keep(key, m.text);
      }
    } else if (tx && !ox) {
      if (!bx) keep(key, tx.text);
      else if (tx.text !== bx.text) {
        const m = lineMerge(bx.text, "", tx.text);
        conflicts += m.conflicts;
        keep(key, m.text);
      }
    } else keep(key, block.text);
  }
  // A section that ended its doc and now sits mid-doc gets the blank line the others have.
  const ended = new Set([b, o, t].map((list) => keyOf(list.at(-1) as Block)));
  const text = kept
    .map((k, i) => {
      if (i === kept.length - 1 || !k.text) return k.text;
      const line = k.text.endsWith("\n") ? k.text : `${k.text}\n`;
      return ended.has(k.key) && !line.endsWith("\n\n") && kept[i + 1]?.text.startsWith("#")
        ? `${line}\n`
        : line;
    })
    .join("");

  // Every section must land once, under a parent one side gave it: else git's merge, not a guess.
  if (conflicts === 0) {
    const again = blocksOf(text);
    if (!again) return null;
    keyAll([again]);
    const got = new Map(again.map((x) => [x.key, x]));
    const placed = kept.filter((k) => k.text);
    const parts = again.filter((x) => x.text);
    if (got.size !== again.length || parts.length !== placed.length) return null;
    for (const k of placed) {
      const x = got.get(k.key);
      const from = [om.get(k.key), tm.get(k.key)].filter((y): y is Block => !!y);
      if (!x || (from.length && !from.some((y) => y.up === x.up))) return null;
    }
  }
  return { text, conflicts };
}

/** Ours' sections in theirs' order, ours' new ones kept after the section before them. */
function reordered(o: Block[], t: Block[]): Block[] {
  const tIndex = new Map(t.map((x, i) => [keyOf(x), i]));
  const placed = o.filter((x) => tIndex.has(keyOf(x)));
  placed.sort((x, y) => (tIndex.get(keyOf(x)) ?? 0) - (tIndex.get(keyOf(y)) ?? 0));
  const out = [...placed];
  let prev: string | null = null;
  for (const x of o) {
    const k = keyOf(x);
    if (tIndex.has(k)) {
      prev = k;
      continue;
    }
    const at = prev === null ? 0 : out.findIndex((e) => keyOf(e) === prev) + 1;
    out.splice(at, 0, x);
    prev = k;
  }
  return out;
}
