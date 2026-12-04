/**
 * The merge driver git runs for a Markdown file: `anur-merge <base> <ours> <theirs> <path>`,
 * with the result written over <ours> and exit 0 when clean, 1 when conflicts are left.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mergeDoc, type LineMerge } from "./merge.ts";

/** git's own line merge of three texts, labelled as Anur's page shows them. */
export const gitLineMerge: LineMerge = (base, ours, theirs) => {
  const dir = mkdtempSync(path.join(tmpdir(), "anur-merge-"));
  try {
    const [b, o, t] = ["base", "ours", "theirs"].map((n) => path.join(dir, n)) as [
      string,
      string,
      string,
    ];
    writeFileSync(b, base);
    writeFileSync(o, ours);
    writeFileSync(t, theirs);
    const r = spawnSync(
      "git",
      ["merge-file", "-p", "-L", "yours", "-L", "base", "-L", "theirs", o, b, t],
      {
        encoding: "utf8",
      },
    );
    return { text: r.stdout, conflicts: Math.max(0, r.status ?? 1) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Runs the merge on git's three files; returns the exit code git expects. */
export function runDriver([basePath, oursPath, theirsPath]: string[]): number {
  if (!basePath || !oursPath || !theirsPath) return 2;
  try {
    const [base, ours, theirs] = [basePath, oursPath, theirsPath].map((p) =>
      readFileSync(p, "utf8"),
    ) as [string, string, string];
    const merged = mergeDoc(base, ours, theirs, gitLineMerge);
    if (merged) {
      writeFileSync(oursPath, merged.text);
      return merged.conflicts > 0 ? 1 : 0;
    }
  } catch {
    // Anything unexpected: git's own merge below.
  }
  const r = spawnSync("git", [
    "merge-file",
    "-L",
    "yours",
    "-L",
    "base",
    "-L",
    "theirs",
    oursPath,
    basePath,
    theirsPath,
  ]);
  return (r.status ?? 1) === 0 ? 0 : 1;
}
