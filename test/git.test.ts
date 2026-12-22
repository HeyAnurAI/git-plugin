import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginInstance, PluginStatus } from "@anur/plugin-api";
import {
  activate,
  inAnur,
  keepBoth,
  keepSide,
  message,
  obsidianGitOn,
  openFrom,
  quietFor,
  repoName,
  webOf,
} from "../src/index.ts";
import { runWith } from "@anur/plugin-tools/test";

const temp = (p: string) => mkdtempSync(path.join(tmpdir(), p));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A folder with the Git plugin on, as Anur gives it a context; GitHub is a bare repo on disk. */
function open(folder: string, name: string, values: Record<string, string | boolean> = {}) {
  const statuses: (PluginStatus | null)[] = [];
  const settings: Record<string, string | boolean> = {
    syncMinutes: "0",
    pullOnOpen: false,
    pushOnQuit: true,
    commitMessage: "Anur: {{date}} by {{name}}",
    ...values,
  };
  let changed = 0;
  const timers: (() => void | Promise<void>)[] = [];
  const ctx: PluginContext = {
    folder,
    inICloud: false,
    person: { name, handle: name.toLowerCase() },
    setting: ((k: string) => settings[k]) as PluginContext["setting"],
    setSetting: (k, v) => {
      settings[k] = v;
      return Promise.resolve();
    },
    run: runWith(() => Promise.resolve(process.env.PATH ?? "")),
    status: (s) => statuses.push(s),
    panel: () => undefined,
    page: () => null,
    onPage: () => () => undefined,
    voice: { ready: () => Promise.resolve(false), speak: () => Promise.resolve(null) },
    ask: () => Promise.resolve(null),
    notify: () => undefined,
    every: (_ms, fn) => {
      timers.push(fn);
      return () => undefined;
    },
    onQuit: () => undefined,
    filesChanged: () => {
      changed++;
    },
    secret: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
    openExternal: () => Promise.resolve(),
    trash: () => Promise.resolve(),
  };
  const plugin: PluginInstance = activate(ctx);
  const act = (a: string) => plugin.actions?.[a]?.() ?? Promise.resolve("no action");
  /** Fires the plugin's timers, as the minutes passing would. */
  const tick = async () => {
    for (const fn of timers) await fn();
  };
  return { plugin, act, statuses, changed: () => changed, settings, tick };
}
const settle = () => new Promise((r) => setTimeout(r, 1500));
/** Waits until `ok` holds, for slow machines and busy test runs; up to 15 s. */
async function until(ok: () => boolean) {
  for (let waited = 0; !ok() && waited < 15_000; waited += 100)
    await new Promise((r) => setTimeout(r, 100));
}

describe("Open from GitHub", () => {
  /** A PATH with only what's put in it: nothing, or a `gh` that fails as when signed out. */
  const listWith = (bin: string) => openFrom.list(runWith(() => Promise.resolve(bin)));

  it("says to install gh when it isn't on this computer", async () => {
    await expect(listWith(temp("no-gh-"))).rejects.toThrow(/Install GitHub's command line tool/);
  });

  it("says to sign in when gh is there and signed out", async () => {
    const bin = temp("gh-out-");
    writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho 'run: gh auth login' >&2\nexit 4\n", {
      mode: 0o755,
    });
    await expect(listWith(bin)).rejects.toThrow(/^Sign in to GitHub first/);
  });
});

describe("the Git plugin", () => {
  it("names a repo and a commit as a person reads them", () => {
    expect(repoName("/Users/sam/Anur/Launch Plans")).toBe("Launch-Plans");
    expect(message("Anur: {{date}} by {{name}}", "Sam", new Date(2026, 10, 19, 9, 5))).toBe(
      "Anur: 2026-11-19 09:05 by Sam",
    );
    expect(webOf("git@github.com:harshit-pi/plans.git")).toBe(
      "https://github.com/harshit-pi/plans",
    );
    expect(webOf("https://github.com/harshit-pi/plans.git")).toBe(
      "https://github.com/harshit-pi/plans",
    );
  });

  it("makes a folder a repo when it's switched on, on this Mac only", async () => {
    const folder = temp("anur-git-init-");
    writeFileSync(path.join(folder, "plan.md"), "# Plan\n");
    const a = open(folder, "Sam");
    await settle();
    expect(existsSync(path.join(folder, ".git"))).toBe(true);
    expect(git(folder, "log", "--format=%s")).toBe("Anur: first version");
    expect(a.statuses.at(-1)?.text).toBe("Not on GitHub");
    expect(a.statuses.at(-1)?.actions?.[0]?.id).toBe("createRepo");
  });

  it("syncs two people's folders through one remote, and shows a clash until it's resolved", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    // Sam's folder: on, given a remote, synced.
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £5.\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    // Priya clones it, as Open from GitHub would, and edits.
    const priya = path.join(temp("anur-git-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    const b = open(priya, "Priya");
    await settle();
    writeFileSync(path.join(priya, "plan.md"), "# Plan\n\nPrice: £5.\n\n## Launch\n\nDecember.\n");
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(git(priya, "log", "-1", "--format=%an %s")).toMatch(
      /^Priya Anur: \d{4}-\d\d-\d\d \d\d:\d\d by Priya$/,
    );
    // Sam's next sync brings Priya's section, and Anur is told to read the files again.
    const before = a.changed();
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    expect(readFileSync(path.join(sam, "plan.md"), "utf8")).toContain("## Launch");
    expect(a.changed()).toBeGreaterThan(before);
    // Both change the same line: the second to sync sees the clash.
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £4.\n\n## Launch\n\nDecember.\n");
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(path.join(priya, "plan.md"), "# Plan\n\nPrice: £6.\n\n## Launch\n\nDecember.\n");
    expect(await b.act("syncNow")).toMatch(/changed the same lines in plan\.md/);
    expect(readFileSync(path.join(priya, "plan.md"), "utf8")).toContain("<<<<<<<");
    expect(b.statuses.at(-1)).toMatchObject({ text: "1 to resolve", tone: "warn" });
    expect(await b.act("syncNow")).toMatch(/Still to resolve: plan\.md/);
    // Priya keeps a side, as Anur's conflict bar does; the next sync finishes the merge.
    writeFileSync(path.join(priya, "plan.md"), "# Plan\n\nPrice: £4.\n\n## Launch\n\nDecember.\n");
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    expect(readFileSync(path.join(sam, "plan.md"), "utf8")).toBe(
      "# Plan\n\nPrice: £4.\n\n## Launch\n\nDecember.\n",
    );
    expect(a.statuses.at(-1)?.lines?.find((l) => l.label === "Last synced")?.value).toBe(
      "just now",
    );
  }, 60_000);

  it("merges two people's new sections side by side, where git's line merge would clash", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "map.md"), "### Daily\n\n#### Duy\n\n## Iterations\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    // Anur's merge is set in the repo's own settings, not in its files.
    expect(git(sam, "config", "merge.anur.driver")).toContain("anur-merge");
    expect(readFileSync(path.join(sam, ".git", "info", "attributes"), "utf8")).toContain(
      "*.md merge=anur",
    );
    expect(git(sam, "status", "--porcelain")).toBe("");
    const duy = path.join(temp("anur-git-duy-"), "map");
    execFileSync("git", ["clone", "-q", origin, duy]);
    const b = open(duy, "Duy");
    await settle();
    // Sam adds a sibling, Duy children: both at the same line of the file.
    writeFileSync(
      path.join(sam, "map.md"),
      "### Daily\n\n#### Duy\n\n#### Sam\n\n##### Make content\n\n## Iterations\n",
    );
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(
      path.join(duy, "map.md"),
      "### Daily\n\n#### Duy\n\n##### Prep the pitch\n\n## Iterations\n",
    );
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(readFileSync(path.join(duy, "map.md"), "utf8")).toBe(
      "### Daily\n\n#### Duy\n\n##### Prep the pitch\n\n#### Sam\n\n##### Make content\n\n## Iterations\n",
    );
  }, 30_000);

  it("settles every conflict as one side, keeping the rest of the merge", () => {
    const text =
      "# Plan\n\nKept.\n<<<<<<< yours\nMine.\n=======\nTheirs.\n>>>>>>> theirs\nAfter.\n";
    expect(keepSide(text, "ours")).toBe("# Plan\n\nKept.\nMine.\nAfter.\n");
    expect(keepSide(text, "theirs")).toBe("# Plan\n\nKept.\nTheirs.\nAfter.\n");
  });

  it("keeps both sides' lines of a log, each once, and knows Anur's own files", () => {
    const text =
      '{"id":"a"}\n<<<<<<< yours\n{"id":"b"}\n{"id":"same"}\n=======\n{"id":"same"}\n{"id":"c"}\n>>>>>>> theirs\n';
    expect(keepBoth(text)).toBe('{"id":"a"}\n{"id":"b"}\n{"id":"same"}\n{"id":"c"}\n');
    // With the base shown (diff3), the base's lines are not added again; a last line gets its newline.
    const diff3 =
      '<<<<<<< yours\n{"id":"b"}\n||||||| base\n{"id":"old"}\n=======\n{"id":"c"}\n>>>>>>> theirs';
    expect(keepBoth(`{"id":"a"}\n${diff3}`)).toBe('{"id":"a"}\n{"id":"b"}\n{"id":"c"}\n');
    expect(keepBoth('{"id":"a"}\n')).toBe('{"id":"a"}\n');
    expect(inAnur(".anur/docs/d/ids/x.jsonl")).toBe(true);
    expect(inAnur("notes/repo/.anur/people/x.json")).toBe(true);
    expect(inAnur("notes/anur/plan.md")).toBe(false);
    expect(inAnur("my.anur/plan.md")).toBe(false);
  });

  it("with the folder's own merge line, plain git keeps both sides' lines of a log", () => {
    const repo = temp("anur-git-union-");
    git(repo, "init", "-q", "-b", "main");
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      writeFileSync(path.join(repo, rel), text);
    };
    const commit = (m: string) => {
      git(repo, "add", "-A");
      git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", m);
    };
    const LOG = ".anur/docs/d1/ids/dev1.jsonl";
    put(".anur/.gitattributes", "** linguist-generated=true\n*.jsonl merge=union\n");
    put(LOG, '{"id":"l1"}\n');
    put("notes.jsonl", '{"id":"n1"}\n');
    commit("start");
    git(repo, "checkout", "-q", "-b", "other");
    put(LOG, '{"id":"l1"}\n{"id":"theirs"}\n');
    put("notes.jsonl", '{"id":"n1"}\n{"id":"theirs"}\n');
    commit("theirs");
    git(repo, "checkout", "-q", "main");
    put(LOG, '{"id":"l1"}\n{"id":"ours"}\n');
    commit("ours");
    // No Anur involved: git's own merge, as Obsidian Git or the terminal runs it.
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "merge", "-q", "other");
    expect(readFileSync(path.join(repo, LOG), "utf8")).toBe(
      '{"id":"l1"}\n{"id":"ours"}\n{"id":"theirs"}\n',
    );
    // A log outside .anur/ is not Anur's: it still clashes as git has it.
    put("notes.jsonl", '{"id":"n1"}\n{"id":"ours"}\n');
    commit("ours 2");
    git(repo, "checkout", "-q", "other");
    put("notes.jsonl", '{"id":"n1"}\n{"id":"theirs"}\n{"id":"theirs2"}\n');
    commit("theirs 2");
    expect(() =>
      git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "merge", "-q", "main"),
    ).toThrow();
  });

  it("settles clashes in .anur/ by itself, and still stops for a clash in a doc", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    const inSam = (...p: string[]) => path.join(sam, ...p);
    const put = (root: string, rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    };
    // A folder as an older Anur left it: no merge line for its logs, so git's own merge clashes.
    const LOG = ".anur/docs/d1/ids/dev1.jsonl";
    const HISTORY = ".anur/docs/d1/history/s1/dev2.jsonl";
    const LAYOUT = ".anur/docs/d1/layout/dev1.offsets.json";
    put(sam, "plan.md", "# Plan\n\nPrice: £5.\n");
    put(sam, LOG, '{"id":"l1"}\n');
    put(sam, HISTORY, '{"id":"h1"}\n');
    put(sam, LAYOUT, '{"x":1}\n');
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const priya = path.join(temp("anur-git-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    const b = open(priya, "Priya");
    await settle();
    const inPriya = (...p: string[]) => path.join(priya, ...p);

    // Both add to one log, both change one layout file, and Sam deletes a history file Priya adds to.
    put(sam, LOG, '{"id":"l1"}\n{"id":"sam"}\n');
    put(sam, LAYOUT, '{"x":2}\n');
    rmSync(inSam(HISTORY));
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    put(priya, LOG, '{"id":"l1"}\n{"id":"priya"}\n');
    put(priya, LAYOUT, '{"x":3}\n');
    put(priya, HISTORY, '{"id":"h1"}\n{"id":"h2"}\n');
    // Nothing to ask Priya: it syncs, with both people's lines, her own layout, and the file kept.
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(
      b.statuses.some((s) => s?.text === "1 to resolve" || /to resolve/.test(s?.text ?? "")),
    ).toBe(false);
    expect(readFileSync(inPriya(LOG), "utf8").trim().split("\n").sort()).toEqual([
      '{"id":"l1"}',
      '{"id":"priya"}',
      '{"id":"sam"}',
    ]);
    expect(readFileSync(inPriya(LAYOUT), "utf8")).toBe('{"x":3}\n');
    expect(readFileSync(inPriya(HISTORY), "utf8")).toBe('{"id":"h1"}\n{"id":"h2"}\n');
    expect(git(priya, "status", "--porcelain")).toBe("");
    // Sam gets the same.
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    expect(readFileSync(inSam(LOG), "utf8")).toBe(readFileSync(inPriya(LOG), "utf8"));
    expect(existsSync(inSam(HISTORY))).toBe(true);

    // The other way round: Priya deletes a file Sam adds to. It is kept there too.
    put(sam, HISTORY, '{"id":"h1"}\n{"id":"h2"}\n{"id":"h3"}\n');
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    rmSync(inPriya(HISTORY));
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(readFileSync(inPriya(HISTORY), "utf8")).toContain('"h3"');

    // A clash in a doc still stops, and names only the doc: the log beside it is settled meanwhile.
    put(sam, "plan.md", "# Plan\n\nPrice: £4.\n");
    put(sam, LOG, `${readFileSync(inSam(LOG), "utf8")}{"id":"sam2"}\n`);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    put(priya, "plan.md", "# Plan\n\nPrice: £6.\n");
    put(priya, LOG, `${readFileSync(inPriya(LOG), "utf8")}{"id":"priya2"}\n`);
    const said = await b.act("syncNow");
    expect(said).toMatch(/changed the same lines in plan\.md\./);
    expect(said).not.toContain(".anur");
    expect(b.statuses.at(-1)).toMatchObject({ text: "1 to resolve", tone: "warn" });
    expect(readFileSync(inPriya(LOG), "utf8")).not.toContain("<<<<<<<");
    expect(await b.act("syncNow")).toMatch(/Still to resolve: plan\.md\./);
    // Once she keeps a side in the doc, the merge finishes with both log lines in.
    expect(await b.act("keepMine")).toBe("Synced with GitHub.");
    expect(readFileSync(inPriya("plan.md"), "utf8")).toBe("# Plan\n\nPrice: £6.\n");
    const log = readFileSync(inPriya(LOG), "utf8");
    expect(log).toContain('"sam2"');
    expect(log).toContain('"priya2"');
  }, 90_000);

  it("knows how long since a changed file was written, and when Obsidian Git also syncs", async () => {
    const folder = temp("anur-git-quiet-");
    writeFileSync(path.join(folder, "a.md"), "x");
    const then = Date.now() / 1000 - 40;
    utimesSync(path.join(folder, "a.md"), then, then);
    expect(await quietFor(folder, [])).toBeNull();
    expect(await quietFor(folder, ["a.md"])).toBeGreaterThanOrEqual(39_000);
    expect(await obsidianGitOn(folder)).toBe(false);
    mkdirSync(path.join(folder, ".obsidian"));
    writeFileSync(path.join(folder, ".obsidian", "community-plugins.json"), '["obsidian-git"]');
    expect(await obsidianGitOn(folder)).toBe(true);
  });

  it("pulls without pushing, and settles a clash from the panel or undoes the pull", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £5.\n\n## Notes\n\nOne.\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const priya = path.join(temp("anur-git-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    const b = open(priya, "Priya");
    await settle();
    // Pull now brings Priya Sam's change and sends nothing of hers.
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £5.\n\n## Notes\n\nOne.\nTwo.\n");
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(path.join(priya, "plan.md"), "# Plan\n\nPrice: £6.\n\n## Notes\n\nOne.\n");
    expect(await b.act("pullNow")).toBe("Pulled from GitHub.");
    expect(readFileSync(path.join(priya, "plan.md"), "utf8")).toContain("Two.");
    expect(git(origin, "log", "-1", "--format=%an")).toBe("Sam");
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    // A clash on the price: Undo this pull goes back, and nothing syncs by itself.
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £4.\n\n## Notes\n\nOne.\nTwo.\n");
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(
      path.join(priya, "plan.md"),
      "# Plan\n\nPrice: £7.\n\n## Notes\n\nOne.\nTwo.\nThree.\n",
    );
    expect(await b.act("syncNow")).toMatch(/changed the same lines/);
    expect(b.statuses.at(-1)?.actions?.map((x) => x.id)).toEqual([
      "keepMine",
      "keepTheirs",
      "undoPull",
    ]);
    expect(await b.act("undoPull")).toMatch(/Back to before that pull/);
    expect(readFileSync(path.join(priya, "plan.md"), "utf8")).toBe(
      "# Plan\n\nPrice: £7.\n\n## Notes\n\nOne.\nTwo.\nThree.\n",
    );
    // Sync now tries again; Keep all theirs settles the price and keeps her Three.
    expect(await b.act("syncNow")).toMatch(/changed the same lines/);
    expect(await b.act("keepTheirs")).toBe("Synced with GitHub.");
    expect(readFileSync(path.join(priya, "plan.md"), "utf8")).toBe(
      "# Plan\n\nPrice: £4.\n\n## Notes\n\nOne.\nTwo.\nThree.\n",
    );
    expect(git(origin, "log", "-1", "--format=%an")).toBe("Priya");
  }, 60_000);

  it("on When you pause, sends a change only once its file has been still for a while", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n");
    const a = open(sam, "Sam", { syncMinutes: "auto" });
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    // Just typed: the timer leaves it.
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nHalf-ty");
    await a.tick();
    expect(git(origin, "show", "main:plan.md")).toBe("# Plan");
    // Still for 40 s: the next tick sends it.
    const then = Date.now() / 1000 - 40;
    utimesSync(path.join(sam, "plan.md"), then, then);
    await a.tick();
    expect(git(origin, "show", "main:plan.md")).toBe("# Plan\n\nHalf-ty");
  }, 60_000);

  // "Synced 2h ago" while it checked each minute read as if it had stopped pulling (found 2026-12-04).
  it("on When you pause, a check that finds nothing to take or send counts as synced", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const priya = path.join(temp("anur-git-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    const b = open(priya, "Priya", { syncMinutes: "auto" });
    await settle();
    expect(b.statuses.at(-1)?.text).toBe("Ready to sync");
    await b.tick();
    expect(b.statuses.at(-1)?.text).toBe("Synced just now");
    expect(b.statuses.at(-1)?.lines?.find((l) => l.label === "Last synced")?.value).toBe(
      "just now",
    );
  }, 60_000);

  // Commits an agent made with `git commit` sat unpushed for hours, "Synced 4h ago" (found 2026-12-05).
  it("on When you pause, sends commits made outside Anur, with nothing else changed", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n");
    const a = open(sam, "Sam", { syncMinutes: "auto" });
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    // Committed outside Anur: the folder is clean, one commit ahead of GitHub.
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nCommitted outside.\n");
    git(sam, "add", "-A");
    git(sam, "-c", "user.name=Agent", "-c", "user.email=a@example.com", "commit", "-qm", "Outside");
    // A minute on: the plugin checks GitHub at most once a minute.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    try {
      await a.tick();
    } finally {
      vi.useRealTimers();
    }
    expect(git(origin, "show", "main:plan.md")).toBe("# Plan\n\nCommitted outside.");
    expect(a.statuses.at(-1)?.text).toBe("Synced just now");
  }, 60_000);

  // "1 to resolve" stayed for 38 minutes after the clash was settled, and nothing synced (found 2026-12-08).
  it("on When you pause, a clash settled on the page or outside Anur clears by itself", async () => {
    const origin = temp("anur-git-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nPrice: £5.\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const priya = path.join(temp("anur-git-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    const b = open(priya, "Priya", { syncMinutes: "auto" });
    await settle();
    const plan = path.join(priya, "plan.md");
    const clash = async (sams: string, priyas: string) => {
      writeFileSync(path.join(sam, "plan.md"), sams);
      expect(await a.act("syncNow")).toBe("Synced with GitHub.");
      writeFileSync(plan, priyas);
      expect(await b.act("syncNow")).toMatch(/changed the same lines in plan\.md/);
      expect(b.statuses.at(-1)?.text).toBe("1 to resolve");
    };
    const still = () => {
      const then = Date.now() / 1000 - 40;
      utimesSync(plan, then, then);
    };
    // Markers still in the file, however long it has been still: the clash waits for the person.
    await clash("# Plan\n\nPrice: £4.\n", "# Plan\n\nPrice: £6.\n");
    still();
    await b.tick();
    expect(b.statuses.at(-1)?.text).toBe("1 to resolve");
    expect(existsSync(path.join(priya, ".git", "MERGE_HEAD"))).toBe(true);
    // Priya keeps her side on the page. The item says so at once; the merge waits for the pause.
    writeFileSync(plan, "# Plan\n\nPrice: £6.\n");
    await b.tick();
    expect(b.statuses.at(-1)?.text).toBe("Resolved · syncs when you pause");
    expect(existsSync(path.join(priya, ".git", "MERGE_HEAD"))).toBe(true);
    still();
    await b.tick();
    expect(b.statuses.at(-1)?.text).toBe("Synced just now");
    expect(existsSync(path.join(priya, ".git", "MERGE_HEAD"))).toBe(false);
    expect(git(origin, "show", "main:plan.md")).toBe("# Plan\n\nPrice: £6.");
    // The next clash is finished outside Anur, with git itself: the notice goes the same way.
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    await clash("# Plan\n\nPrice: £3.\n", "# Plan\n\nPrice: £8.\n");
    writeFileSync(plan, "# Plan\n\nPrice: £8.\n");
    git(priya, "add", "-A");
    git(
      priya,
      "-c",
      "user.name=Agent",
      "-c",
      "user.email=a@example.com",
      "commit",
      "-q",
      "--no-edit",
    );
    await b.tick();
    expect(b.statuses.at(-1)?.text).toBe("Synced just now");
    expect(git(origin, "show", "main:plan.md")).toBe("# Plan\n\nPrice: £8.");
  }, 60_000);

  // "1 to resolve" stayed a minute after Keep both on the map (Harshit, 2026-12-10).
  it("says a clash is resolved at its next check, without syncing, and only once no marker is left", async () => {
    const origin = temp("anur-git-settle-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-settle-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\n## Price\n\n£5.\n\n## Date\n\nMay.\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const priya = path.join(temp("anur-git-settle-priya-"), "plan");
    execFileSync("git", ["clone", "-q", origin, priya]);
    // Syncs when she chooses: only the check while a clash is open runs on its own.
    const b = open(priya, "Priya");
    await settle();
    const plan = path.join(priya, "plan.md");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\n## Price\n\n£4.\n\n## Date\n\nJune.\n");
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    writeFileSync(plan, "# Plan\n\n## Price\n\n£6.\n\n## Date\n\nJuly.\n");
    expect(await b.act("syncNow")).toMatch(/changed the same lines in plan\.md/);
    expect(b.statuses.at(-1)?.text).toBe("1 to resolve");
    const markers = (t: string) => (t.match(/^<{7} /gm) ?? []).length;
    expect(markers(readFileSync(plan, "utf8"))).toBe(2);
    // One of two conflicts kept: a marker is left, so it still says so.
    const text = readFileSync(plan, "utf8");
    const first = text.indexOf("<<<<<<< ");
    const end = text.indexOf("\n", text.indexOf(">>>>>>> ", first)) + 1;
    writeFileSync(plan, text.slice(0, first) + "£6.\n" + text.slice(end));
    await b.tick();
    expect(b.statuses.at(-1)).toMatchObject({ text: "1 to resolve", tone: "warn" });
    // The last one kept: resolved at the next check, the merge left for Sync now.
    writeFileSync(plan, "# Plan\n\n## Price\n\n£6.\n\n## Date\n\nJuly.\n");
    await b.tick();
    expect(b.statuses.at(-1)).toMatchObject({
      text: "Resolved · syncs when you pause",
      tone: "ok",
    });
    expect((b.statuses.at(-1)?.actions ?? []).map((x) => x.id)).not.toContain("keepMine");
    expect(existsSync(path.join(priya, ".git", "MERGE_HEAD"))).toBe(true);
    expect(await b.act("syncNow")).toBe("Synced with GitHub.");
    expect(b.statuses.at(-1)?.text).toBe("Synced just now");
    expect(git(origin, "show", "main:plan.md")).toBe(
      "# Plan\n\n## Price\n\n£6.\n\n## Date\n\nJuly.",
    );
  }, 60_000);

  it("puts back a branch a cut-off commit left as a stale lock, and says when a commit fails", async () => {
    const origin = temp("anur-git-lock-origin-");
    git(origin, "init", "-q", "--bare", "-b", "main");
    const sam = temp("anur-git-lock-sam-");
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n");
    const a = open(sam, "Sam");
    await settle();
    git(sam, "remote", "add", "origin", origin);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    const head = git(sam, "rev-parse", "HEAD");
    // As in iCloud: the commit's rename never happened; the branch is only its lock.
    const lock = path.join(sam, ".git/refs/heads/main.lock");
    writeFileSync(lock, `${head}\n`);
    rmSync(path.join(sam, ".git/refs/heads/main"));
    writeFileSync(path.join(sam, "plan.md"), "# Plan\n\nMore.\n");
    // A fresh lock may be git at work: left alone, and the failed commit is the reason given.
    expect(await a.act("syncNow")).toMatch(/main\.lock/);
    expect(a.statuses.at(-1)).toMatchObject({ text: "Sync failed" });
    expect(existsSync(lock)).toBe(true);
    // Minutes old, nothing holds it: the branch comes back and the sync goes through.
    const old = new Date(Date.now() - 30 * 60_000);
    utimesSync(lock, old, old);
    expect(await a.act("syncNow")).toBe("Synced with GitHub.");
    expect(existsSync(lock)).toBe(false);
    expect(git(sam, "rev-parse", "HEAD~1")).toBe(head);
    expect(git(origin, "rev-parse", "main")).toBe(git(sam, "rev-parse", "HEAD"));
  }, 60_000);

  it("never makes a space that holds repos into a repo, nor syncs one inside another repo", async () => {
    // ~/workspace with a code repo inside: Git leaves it alone.
    const workspace = temp("anur-git-holds-");
    mkdirSync(path.join(workspace, "api"));
    git(path.join(workspace, "api"), "init", "-q");
    const a = open(workspace, "Sam");
    await until(() => a.statuses.at(-1)?.text === "Holds repos");
    expect(existsSync(path.join(workspace, ".git"))).toBe(false);
    expect(a.statuses.at(-1)).toMatchObject({ text: "Holds repos", tone: "warn" });
    expect(await a.act("createRepo")).toMatch(/holds repos, so Git won't make it one/);
    // A space inside a repo: no commit lands in the repo around it.
    const outer = temp("anur-git-outer-");
    git(outer, "init", "-q");
    const inner = path.join(outer, "docs");
    mkdirSync(inner);
    writeFileSync(path.join(inner, "plan.md"), "# Plan\n");
    const b = open(inner, "Sam");
    await until(() => b.statuses.at(-1)?.text === "In another repo");
    expect(b.statuses.at(-1)).toMatchObject({ text: "In another repo" });
    expect(await b.act("syncNow")).toMatch(/inside the repo at/);
    expect(() => git(outer, "log", "-1")).toThrow();
  });

  it("works in iCloud Drive without waiting: the folder's notice warns instead", async () => {
    const folder = path.join(temp("anur-git-icloud-"), "Library", "Mobile Documents", "docs");
    mkdirSync(folder, { recursive: true });
    const statuses: (PluginStatus | null)[] = [];
    activate({
      folder,
      inICloud: true,
      person: { name: "Sam", handle: null },
      setting: ((k: string) => (k === "syncMinutes" ? "0" : false)) as PluginContext["setting"],
      setSetting: () => Promise.resolve(),
      run: runWith(() => Promise.resolve(process.env.PATH ?? "")),
      status: (s) => statuses.push(s),
      panel: () => undefined,
      page: () => null,
      onPage: () => () => undefined,
      voice: { ready: () => Promise.resolve(false), speak: () => Promise.resolve(null) },
      ask: () => Promise.resolve(null),
      notify: () => undefined,
      every: () => () => undefined,
      onQuit: () => undefined,
      filesChanged: () => undefined,
      secret: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
      openExternal: () => Promise.resolve(),
      trash: () => Promise.resolve(),
    });
    await settle();
    expect(existsSync(path.join(folder, ".git"))).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ text: "Not on GitHub", tone: "ok" });
  });
});
