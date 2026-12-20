import { describe, expect, it } from "vitest";
import { gitLineMerge } from "../src/driver.ts";
import { blocksOf, mergeDoc } from "../src/merge.ts";

const merge = (base: string, ours: string, theirs: string) =>
  mergeDoc(base, ours, theirs, gitLineMerge);

describe("Anur's section merge", () => {
  it("merges two people adding under neighbouring sections, where git's line merge clashed", () => {
    // Team Mindmap, 2026-12-03 17:11: Harshit added a sibling, Duy children, at the same line.
    const base = "### Daily\n\n#### Duy\n\n## Iterations\n\nText.\n";
    const ours =
      "### Daily\n\n#### Duy\n\n#### Harshit\n\n##### Make content\n\n## Iterations\n\nText.\n";
    const theirs =
      '### Daily\n\n#### Duy\n\n##### Prep for "Canva that execute"\n\n##### New section\n\n## Iterations\n\nText.\n';
    expect(gitLineMerge(base, ours, theirs).conflicts).toBeGreaterThan(0);
    expect(merge(base, ours, theirs)).toEqual({
      text: '### Daily\n\n#### Duy\n\n##### Prep for "Canva that execute"\n\n##### New section\n\n#### Harshit\n\n##### Make content\n\n## Iterations\n\nText.\n',
      conflicts: 0,
    });
  });

  it("keeps edits to different sections' text", () => {
    const base = "# Plan\n\n## A\n\nOne.\n\n## B\n\nTwo.\n";
    const ours = "# Plan\n\n## A\n\nOne, ours.\n\n## B\n\nTwo.\n";
    const theirs = "# Plan\n\n## A\n\nOne.\n\n## B\n\nTwo, theirs.\n";
    expect(merge(base, ours, theirs)?.text).toBe(
      "# Plan\n\n## A\n\nOne, ours.\n\n## B\n\nTwo, theirs.\n",
    );
  });

  it("leaves a conflict only in the section both changed on the same line", () => {
    const base = "# Plan\n\n## A\n\nOne.\n\n## B\n\nTwo.\n";
    const ours = "# Plan\n\n## A\n\nOne, ours.\n\n## B\n\nTwo, ours.\n";
    const theirs = "# Plan\n\n## A\n\nOne, theirs.\n\n## B\n\nTwo.\n";
    const m = merge(base, ours, theirs);
    expect(m?.conflicts).toBe(1);
    expect(m?.text).toContain("<<<<<<< yours\nOne, ours.\n=======\nOne, theirs.\n>>>>>>> theirs\n");
    expect(m?.text).toContain("## B\n\nTwo, ours.\n");
  });

  it("takes a deletion, and keeps a section deleted on one side and changed on the other as a conflict", () => {
    const base = "# Plan\n\n## A\n\nOne.\n\n## B\n\nTwo.\n";
    expect(merge(base, base, "# Plan\n\n## A\n\nOne.\n")?.text).toBe("# Plan\n\n## A\n\nOne.\n");
    const changed = "# Plan\n\n## A\n\nOne.\n\n## B\n\nTwo, more.\n";
    expect(merge(base, changed, "# Plan\n\n## A\n\nOne.\n")?.conflicts).toBe(1);
  });

  it("follows a reorder on one side while the other adds, the new one after its neighbour", () => {
    const base = "## A\n\n## B\n\n## C\n";
    const ours = "## A\n\n## B\n\n## C\n\n## D\n";
    const theirs = "## C\n\n## A\n\n## B\n";
    expect(merge(base, ours, theirs)?.text).toBe("## C\n\n## D\n\n## A\n\n## B\n");
  });

  it("leaves it to git when it can't tell sections apart or both reordered", () => {
    const twice = "## A\n\nOne.\n\n## A\n\nTwo.\n";
    expect(merge(twice, twice, twice)).toBeNull();
    expect(
      merge("## A\n\n## B\n\n## C\n", "## B\n\n## A\n\n## C\n", "## C\n\n## B\n\n## A\n"),
    ).toBeNull();
    expect(merge("<<<<<<< x\n", "a\n", "b\n")).toBeNull();
  });

  it("reads a # in code or front matter as text, not a heading", () => {
    const doc = "---\ntitle: x\n---\n# Real\n\n```sh\n# not a heading\n```\n";
    expect(blocksOf(doc)?.map((b) => b.path.join("/"))).toEqual(["", "Real"]);
  });

  it("puts a sibling added on one side after the children the other side added", () => {
    const base = "## A\n\n## Z\n";
    const ours = "## A\n\n### A1\n\n## Z\n";
    const theirs = "## A\n\n## B\n\n## Z\n";
    expect(merge(base, ours, theirs)?.text).toBe("## A\n\n### A1\n\n## B\n\n## Z\n");
  });

  it("follows a section under a heading added above it, keeping the other side's edit", () => {
    // Ours added a top heading, so Notes moved under it; theirs added a line to Notes.
    const base = "# Doc\n\n## Notes\n\nOne.\n";
    const ours = "# Doc\n\n# New top\n\n## Notes\n\nOne.\n";
    const theirs = "# Doc\n\n## Notes\n\nOne.\nTwo.\n";
    expect(merge(base, ours, theirs)).toEqual({
      text: "# Doc\n\n# New top\n\n## Notes\n\nOne.\nTwo.\n",
      conflicts: 0,
    });
  });

  it("doesn't bring back a section one side deleted while the other moved it by accident", () => {
    // Ours deleted Voice; theirs added a top heading above it, leaving Voice as it was.
    const base = "# Doc\n\n## Voice\n\nCut words.\n\n## Git\n";
    const ours = "# Doc\n\n## Git\n";
    const theirs = "# Doc\n\n# New top\n\n## Voice\n\nCut words.\n\n## Git\n";
    expect(merge(base, ours, theirs)?.text).not.toContain("Voice");
  });

  it("keeps a top heading added under the title where it was put, over the sections after it", () => {
    const base = "# Doc\n\nIntro.\n\n## Start\n\n## Git\n";
    const theirs = "# Doc\n\nIntro.\n\n# Added\n\n## Start\n\n## Git\n";
    expect(merge(base, base, theirs)?.text).toBe(theirs);
  });
});
