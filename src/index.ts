/**
 * The Git plugin (standard, by Anur): puts a folder on GitHub and keeps it in
 * sync, so a teammate who opens the same repo sees the same docs, threads and
 * decisions. It works through the person's own `git` and GitHub CLI (`gh`),
 * never a token of its own. Like Obsidian's Git plugin, a sync pulls, saves
 * what changed as one commit and pushes. Markdown merges by section (merge.ts),
 * so teammates on different sections never clash; a real clash leaves Git's
 * conflict markers, which Anur's page shows with Keep yours or theirs.
 */
import type { OpenFrom, OpenFromItem, PluginContext, PluginInstance } from "@anur/plugin-api";

import { readdir, readFile, realpath, stat, unlink, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDriver } from "./driver.ts";

// Run by git as the merge driver: `<Anur> <this file> anur-merge <base> <ours> <theirs>`.
if (process.argv[2] === "anur-merge") process.exit(runDriver(process.argv.slice(3)));

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The command git runs to merge a Markdown file: this plugin, run by Anur as Node.
 * With Anur or the plugin gone, git's own line merge, so a merge never fails for it.
 */
export function driverCommand(exec: string, file: string): string {
  const [e, f] = [quote(exec), quote(file)];
  return `if [ -x ${e} ] && [ -f ${f} ]; then ELECTRON_RUN_AS_NODE=1 ${e} ${f} anur-merge %O %A %B; else git merge-file -L yours -L base -L theirs %A %O %B; fi`;
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
  `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** The commit message from its template. */
export function message(template: string, name: string, now = new Date()): string {
  const text = template.replaceAll("{{date}}", stamp(now)).replaceAll("{{name}}", name).trim();
  return text || `Anur: ${stamp(now)}`;
}

/** A repo name GitHub accepts, from a folder's name. */
export function repoName(folder: string): string {
  const base = folder.split("/").filter(Boolean).pop() ?? "anur-folder";
  return (
    base
      .normalize("NFKD")
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 90) || "anur-folder"
  );
}

const ago = (since: number) => {
  const m = Math.round((Date.now() - since) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${String(m)}m ago` : `${String(Math.round(m / 60))}h ago`;
};

/** Whether a folder holds a repo inside it (not its own), a few levels down. */
export async function holdsRepos(folder: string, depth = 4): Promise<boolean> {
  const walk = async (dir: string, left: number): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name === ".anur") continue;
      if (e.name === ".git") {
        if (dir !== folder) return true;
        continue;
      }
      if (e.name.startsWith(".") || left <= 0) continue;
      if (await walk(path.join(dir, e.name), left - 1)) return true;
    }
    return false;
  };
  return walk(folder, depth);
}

/**
 * Locks git left behind and nothing holds: git keeps one for milliseconds, so
 * one minutes old is from a crash or iCloud stopping its rename. A branch's
 * lock holds the commit it was moving to; with the branch gone, that's put back.
 */
export async function healStaleLocks(
  gitDir: string,
  git: (...args: string[]) => Promise<{ code: number; stdout: string }>,
  staleMs = 10 * 60_000,
  now = Date.now(),
): Promise<string[]> {
  const healed: string[] = [];
  const old = async (file: string) => {
    try {
      return now - (await stat(file)).mtimeMs > staleMs;
    } catch {
      return false;
    }
  };
  if (await old(path.join(gitDir, "index.lock"))) {
    await unlink(path.join(gitDir, "index.lock")).catch(() => undefined);
    healed.push("index");
  }
  const heads = path.join(gitDir, "refs", "heads");
  const walk = async (dir: string): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: string[] = [];
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walk(p)));
      else if (e.name.endsWith(".lock")) out.push(p);
    }
    return out;
  };
  for (const lock of await walk(heads)) {
    if (!(await old(lock))) continue;
    const ref = `refs/heads/${path.relative(heads, lock).slice(0, -".lock".length)}`;
    const sha = (await readFile(lock, "utf8").catch(() => "")).trim();
    await unlink(lock).catch(() => undefined);
    const has = (await git("rev-parse", "-q", "--verify", ref)).code === 0;
    const isCommit =
      /^[0-9a-f]{40,64}$/.test(sha) &&
      (await git("cat-file", "-t", sha)).stdout.trim() === "commit";
    if (!has && isCommit) await git("update-ref", ref, sha);
    healed.push(ref);
  }
  return healed;
}

/** A file's conflicts settled as one side throughout, the rest of the merge kept. */
export function keepSide(text: string, keep: "ours" | "theirs"): string {
  const out: string[] = [];
  let at: "outside" | "ours" | "base" | "theirs" = "outside";
  for (const line of text.split(/(?<=\n)/)) {
    if (at === "outside" && /^<{7}(\s|$)/.test(line)) at = "ours";
    else if (at === "ours" && /^\|{7}(\s|$)/.test(line)) at = "base";
    else if ((at === "ours" || at === "base") && /^={7}\s*$/.test(line)) at = "theirs";
    else if (at === "theirs" && /^>{7}(\s|$)/.test(line)) at = "outside";
    else if (at === "outside" || at === keep) out.push(line);
  }
  return out.join("");
}

/**
 * A log's conflicts settled by keeping both sides' lines, each once. `.anur/`'s
 * logs only grow and their readers order lines themselves, so both is always right.
 */
export function keepBoth(text: string): string {
  const out: string[] = [];
  let at: "outside" | "ours" | "base" | "theirs" = "outside";
  let seen = new Set<string>();
  for (const line of text.split(/(?<=\n)/)) {
    if (at === "outside" && /^<{7}(\s|$)/.test(line)) {
      at = "ours";
      seen = new Set();
    } else if (at === "ours" && /^\|{7}(\s|$)/.test(line)) at = "base";
    else if ((at === "ours" || at === "base") && /^={7}\s*$/.test(line)) at = "theirs";
    else if (at === "theirs" && /^>{7}(\s|$)/.test(line)) at = "outside";
    else if (at === "outside") out.push(line);
    else if (at !== "base" && !seen.has(line.trimEnd())) {
      seen.add(line.trimEnd());
      out.push(line.endsWith("\n") ? line : `${line}\n`);
    }
  }
  return out.join("");
}

/** Whether a path in the repo is inside an `.anur/` folder: Anur's own files, never a person's to merge. */
export const inAnur = (file: string): boolean => /(^|\/)\.anur\//.test(file);

/** Whether Obsidian's Git plugin is on in this folder: two syncers make twice the merges. */
export async function obsidianGitOn(folder: string): Promise<boolean> {
  const list = await readFile(
    path.join(folder, ".obsidian", "community-plugins.json"),
    "utf8",
  ).catch(() => "");
  return /"obsidian-git"/.test(list);
}

/** How long, in ms, since a changed file was last written; null when nothing changed. */
export async function quietFor(folder: string, changed: string[], now = Date.now()) {
  let newest = 0;
  for (const f of changed) {
    const m = await stat(path.join(folder, f)).then(
      (s) => s.mtimeMs,
      () => 0,
    );
    if (m > newest) newest = m;
  }
  return changed.length ? now - newest : null;
}

/** A remote's page on GitHub, from its URL. */
export function webOf(remote: string): string | null {
  const m = /github\.com[:/](.+?)(\.git)?$/.exec(remote.trim());
  return m ? `https://github.com/${m[1] ?? ""}` : null;
}

type Phase =
  | { kind: "local" }
  | { kind: "holds" }
  | { kind: "inside"; top: string }
  | { kind: "syncing" }
  | { kind: "synced" }
  /** Files still with markers; none left means settled, the merge finishing at the next quiet sync. */
  | { kind: "conflicts"; files: string[] }
  | { kind: "failed"; why: string };

export function activate(ctx: PluginContext): PluginInstance {
  const git = (...args: string[]) => ctx.run("git", args, { cwd: ctx.folder });
  // Commits carry the person's name even where git has none set.
  const who = () => {
    const id = ["-c", `user.name=${ctx.person.name}`];
    if (ctx.person.handle)
      id.push("-c", `user.email=${ctx.person.handle}@users.noreply.github.com`);
    return id;
  };
  let syncing = false;
  let lastSync: number | null = null;
  let stopTimer: (() => void) | null = null;
  let phase: Phase = { kind: "local" };
  let origin: string | null = null;
  /** After Undo this pull, nothing syncs by itself until Sync now. */
  let paused = false;
  let lastCheck = 0;
  let lastTry = 0;
  let twoSyncers = false;
  /** The phase as it is after an await: report() may have changed it meanwhile. */
  const phaseNow = (): Phase => phase;
  const syncingNow = (): boolean => syncing;
  /** The space can't be a repo of its own: it holds repos, or sits inside one. */
  const stuck = (): boolean => ["holds", "inside"].includes(phase.kind);

  /** The repo this space is part of, when that's a repo around it rather than its own. */
  const outerRepo = async (): Promise<string | null> => {
    const top = await git("rev-parse", "--show-toplevel");
    if (top.code !== 0) return null;
    const [a, b] = await Promise.all([
      realpath(top.stdout.trim()).catch(() => top.stdout.trim()),
      realpath(ctx.folder).catch(() => ctx.folder),
    ]);
    return a === b ? null : a;
  };
  const isRepo = async () =>
    (await git("rev-parse", "--is-inside-work-tree")).code === 0 && !(await outerRepo());
  const remote = async () => {
    const r = await git("remote", "get-url", "origin");
    origin = r.code === 0 ? r.stdout.trim() : null;
    return origin;
  };
  const conflicted = async () =>
    (await git("diff", "--name-only", "--diff-filter=U")).stdout.split("\n").filter(Boolean);
  /** Of git's unmerged files, those whose text still has conflict markers: the rest were resolved on the page. */
  const unresolved = async () => {
    const files = await conflicted();
    if (!files.length) return [];
    const r = await git("grep", "-l", "-e", "^<<<<<<< ", "--", ...files);
    return r.stdout.split("\n").filter(Boolean);
  };
  /**
   * A merge's conflicts inside `.anur/`, settled without asking: nobody can tell which
   * side of a file named by IDs to keep, and keeping one side of a log loses the other's
   * lines. A log keeps both sides' lines; any other file keeps this Mac's; a file one side
   * deleted and the other changed is kept. What it returns is what is still unmerged elsewhere.
   */
  async function settleAnur(): Promise<string[]> {
    const listed = await git("-c", "core.quotePath=false", "ls-files", "-u");
    // Each unmerged path with the sides git has of it: 1 the base, 2 ours, 3 theirs.
    const sides = new Map<string, Set<string>>();
    for (const row of listed.stdout.split("\n")) {
      const m = /^\d+ [0-9a-f]+ ([123])\t(.+)$/.exec(row);
      if (!m?.[1] || !m[2]) continue;
      sides.set(m[2], (sides.get(m[2]) ?? new Set()).add(m[1]));
    }
    for (const [file, has] of sides) {
      if (!inAnur(file)) continue;
      const at = path.join(ctx.folder, file);
      if (has.has("2") && has.has("3")) {
        // Changed on both sides: the text has git's markers.
        const text = await readFile(at, "utf8").catch(() => null);
        if (text !== null)
          await writeFile(at, file.endsWith(".jsonl") ? keepBoth(text) : keepSide(text, "ours"));
        await git("add", "--", file);
      } else if (has.has("3")) {
        // Deleted here, changed there: theirs is kept.
        await git("checkout", "--theirs", "--", file);
        await git("add", "--", file);
      } else if (has.has("2")) {
        // Changed here, deleted there: ours is kept.
        await git("add", "--", file);
      } else await git("rm", "-q", "--cached", "--ignore-unmatch", "--", file);
    }
    return conflicted();
  }
  /** Anur's section merge for this repo's Markdown, in its own git settings: nothing in the files. */
  async function useSectionMerge() {
    await git("config", "--local", "merge.anur.name", "Anur: merge Markdown by section");
    await git(
      "config",
      "--local",
      "merge.anur.driver",
      driverCommand(process.execPath, fileURLToPath(import.meta.url)),
    );
    const file = (await git("rev-parse", "--git-path", "info/attributes")).stdout.trim();
    if (!file) return;
    const at = path.resolve(ctx.folder, file);
    const had = await readFile(at, "utf8").catch(() => "");
    if (/^\*\.md\s+merge=anur\s*$/m.test(had)) return;
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, `${had}${had && !had.endsWith("\n") ? "\n" : ""}*.md merge=anur\n`);
  }
  const changedFiles = async () =>
    (await git("status", "--porcelain", "-z")).stdout
      .split("\0")
      .filter(Boolean)
      .map((l) => l.slice(3));
  const waiting = async () => (await changedFiles()).length;

  /** The status bar's item and the panel a click opens. */
  async function report(next?: Phase) {
    if (next) phase = next;
    const lines: { label: string; value: string; href?: string }[] = [];
    const web = origin ? webOf(origin) : null;
    lines.push(
      origin
        ? {
            label: "Repo",
            value: web?.replace("https://github.com/", "") ?? origin,
            ...(web ? { href: web } : {}),
          }
        : { label: "Repo", value: "Only on this Mac" },
    );
    if (lastSync !== null) lines.push({ label: "Last synced", value: ago(lastSync) });
    const changes = phase.kind === "syncing" ? 0 : await waiting();
    if (changes)
      lines.push({
        label: "Waiting",
        value: `${String(changes)} change${changes === 1 ? "" : "s"}`,
      });
    const every = ctx.setting<string>("syncMinutes");
    lines.push({
      label: "Syncs",
      value: paused
        ? "paused after Undo this pull: Sync now starts again"
        : every === "auto"
          ? "when you pause, and checks each minute"
          : Number(every) > 0
            ? `every ${every} min, when you pause`
            : "when you choose",
    });
    if (twoSyncers)
      lines.push({
        label: "Also syncing",
        value: "Obsidian Git is on here too: two syncers make twice the merges. Turn one off.",
      });
    if (phase.kind === "conflicts" && phase.files.length)
      lines.push({ label: "To resolve", value: phase.files.join(", ") });
    if (phase.kind === "failed") lines.push({ label: "Last try", value: phase.why });
    if (phase.kind === "holds" || phase.kind === "inside") {
      ctx.status({
        text: phase.kind === "holds" ? "Holds repos" : "In another repo",
        tone: "warn",
        lines: [
          phase.kind === "holds"
            ? {
                label: "Why",
                value: "This space holds repos, so Git won't make it one: each repo syncs itself.",
              }
            : {
                label: "Why",
                value: `This space is inside the repo at ${phase.top}. Open that folder as the space to sync it.`,
              },
        ],
        actions: [],
      });
      return;
    }
    const text =
      phase.kind === "syncing"
        ? "Syncing…"
        : phase.kind === "conflicts"
          ? phase.files.length
            ? `${String(phase.files.length)} to resolve`
            : "Resolved · syncs when you pause"
          : phase.kind === "failed"
            ? "Sync failed"
            : !origin
              ? "Not on GitHub"
              : lastSync !== null
                ? `Synced ${ago(lastSync)}`
                : "Ready to sync";
    ctx.status({
      text,
      tone:
        phase.kind === "syncing"
          ? "busy"
          : (phase.kind === "conflicts" && phase.files.length) || phase.kind === "failed"
            ? "warn"
            : "ok",
      lines,
      actions:
        phase.kind === "conflicts" && phase.files.length
          ? [
              { id: "keepMine", label: "Keep all mine" },
              { id: "keepTheirs", label: "Keep all theirs" },
              { id: "undoPull", label: "Undo this pull" },
            ]
          : origin
            ? [
                { id: "syncNow", label: "Sync now" },
                { id: "pullNow", label: "Pull now" },
              ]
            : [{ id: "createRepo", label: "Create private repo on GitHub" }],
    });
  }

  /** Makes the folder a repo, on this Mac only, once it may. */
  async function ensureRepo(): Promise<boolean> {
    if (await isRepo()) {
      await useSectionMerge();
      return true;
    }
    // Never a repo inside a repo, nor over repos (spaces): Git syncs exactly the space.
    const top = await outerRepo();
    if (top) {
      await report({ kind: "inside", top });
      return false;
    }
    if (await holdsRepos(ctx.folder)) {
      await report({ kind: "holds" });
      return false;
    }
    const init = await git("init", "-q", "-b", "main");
    if (init.code !== 0) return false;
    await useSectionMerge();
    await git("add", "-A");
    await git(...who(), "commit", "-q", "--allow-empty", "-m", "Anur: first version");
    return true;
  }

  /** Saves what changed, takes teammates' changes and, unless only pulling, sends yours. */
  async function sync({ push = true }: { push?: boolean } = {}): Promise<string> {
    if (syncing) return "A sync is already running.";
    lastTry = Date.now();
    if (!(await ensureRepo())) {
      if (phase.kind === "holds") return "This space holds repos, so Git won't make it one.";
      if (phase.kind === "inside") return `This space is inside the repo at ${phase.top}.`;
      return "git couldn't start a repo here.";
    }
    if (!(await remote())) {
      await report({ kind: "local" });
      return "This folder isn't on GitHub yet: Create private repo first.";
    }
    syncing = true;
    await report({ kind: "syncing" });
    try {
      const gitDir = (await git("rev-parse", "--absolute-git-dir")).stdout.trim();
      if (gitDir) await healStaleLocks(gitDir, git);
      const before = (await git("rev-parse", "HEAD")).stdout.trim();
      // A merge left half-done: finish it once no markers are left.
      const merging = (await git("rev-parse", "-q", "--verify", "MERGE_HEAD")).code === 0;
      if (merging) {
        await settleAnur();
        const open = await unresolved();
        if (open.length) {
          await report({ kind: "conflicts", files: open });
          return `Still to resolve: ${open.join(", ")}. Keep a side in each, then sync again.`;
        }
        await git("add", "-A");
        await git(...who(), "commit", "--no-edit", "-q");
      }
      await git("add", "-A");
      if ((await git("status", "--porcelain")).stdout.trim()) {
        const committed = await git(
          ...who(),
          "commit",
          "-q",
          "-m",
          message(ctx.setting<string>("commitMessage"), ctx.person.name),
        );
        // A commit that fails is the reason, not the pull that would fail after it.
        if (committed.code !== 0) {
          const why = committed.stderr.trim().split("\n")[0] || "the commit failed";
          await report({ kind: "failed", why });
          return committed.stderr.trim() || "The commit didn't go through.";
        }
      }
      const branch = (await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim() || "main";
      const fetched = await git("fetch", "-q", "origin");
      if (fetched.code !== 0) {
        await report({
          kind: "failed",
          why: fetched.stderr.trim().split("\n")[0] ?? "couldn't reach GitHub",
        });
        return fetched.stderr.trim() || "Couldn't reach GitHub.";
      }
      const theirs = (await git("rev-parse", "-q", "--verify", `origin/${branch}`)).code === 0;
      if (theirs) {
        const merged = await git(...who(), "merge", "--no-edit", "-q", `origin/${branch}`);
        if (merged.code !== 0) {
          // Anur's own files never wait on a person: only what clashed in their docs does.
          const open = await settleAnur();
          ctx.filesChanged();
          if (open.length) {
            await report({ kind: "conflicts", files: open });
            return `A teammate changed the same lines in ${open.join(", ")}. Keep a side in each, then sync again.`;
          }
          // Only `.anur/` clashed, and that is settled: the merge finishes here.
          const midMerge = (await git("rev-parse", "-q", "--verify", "MERGE_HEAD")).code === 0;
          const finished = midMerge
            ? await git(...who(), "commit", "--no-edit", "-q")
            : { code: 1, stderr: merged.stderr };
          if (finished.code !== 0) {
            await report({
              kind: "failed",
              why: (finished.stderr || merged.stderr).trim().split("\n")[0] ?? "the pull failed",
            });
            return (finished.stderr || merged.stderr).trim() || "The pull didn't go through.";
          }
        }
      }
      if ((await git("rev-parse", "HEAD")).stdout.trim() !== before) ctx.filesChanged();
      lastCheck = Date.now();
      if (!push) {
        await report({ kind: "synced" });
        return "Pulled from GitHub.";
      }
      const pushed = await git("push", "-q", "-u", "origin", "HEAD");
      if (pushed.code !== 0) {
        await report({
          kind: "failed",
          why: pushed.stderr.trim().split("\n")[0] ?? "the push failed",
        });
        return pushed.stderr.trim() || "The push didn't go through.";
      }
      lastSync = Date.now();
      return "Synced with GitHub.";
    } finally {
      syncing = false;
      if (phase.kind === "syncing") await report({ kind: "synced" });
    }
  }

  async function createRepo(): Promise<string> {
    if (!(await ensureRepo()))
      return phase.kind === "holds"
        ? "This space holds repos, so Git won't make it one: each repo syncs itself."
        : phase.kind === "inside"
          ? `This space is inside the repo at ${phase.top}. Open that folder as the space to sync it.`
          : "git couldn't start a repo here.";
    const already = await remote();
    if (already) return `This folder is already on GitHub: ${webOf(already) ?? already}`;
    // Only now GitHub: a space that can't be a repo never sends anyone to sign in.
    const signedIn = await ctx.run("gh", ["auth", "status"]);
    if (signedIn.code !== 0) return ghNeeds(signedIn);
    await git("add", "-A");
    await git(...who(), "commit", "-q", "--allow-empty", "-m", "Anur: first version");
    const name = repoName(ctx.folder);
    const made = await ctx.run(
      "gh",
      ["repo", "create", name, "--private", "--source", ".", "--remote", "origin", "--push"],
      { cwd: ctx.folder },
    );
    if (made.code !== 0) return made.stderr.trim() || "GitHub didn't create the repo.";
    await remote();
    lastSync = Date.now();
    await report({ kind: "synced" });
    return `Created the private repo ${name} on GitHub and pushed this folder.`;
  }

  /**
   * What syncs by itself: only once the person has paused (no file written for 20 s), so a
   * half-typed name is never committed and a pull never lands mid-word. On "auto", changes
   * go 30 s after the pause and teammates' are checked each minute; on N minutes, every N.
   */
  async function tick() {
    if (syncing || paused || !origin) return;
    const quiet = await quietFor(ctx.folder, await changedFiles());
    // A clash waits only while a file still has markers. Once the last is gone, kept on the
    // page or settled outside Anur (an agent's `git commit`, another syncer), the next sync
    // finishes the merge: the notice never outlives the clash.
    if (phase.kind === "conflicts") {
      await settled();
      const now = phaseNow();
      if (now.kind !== "conflicts" || now.files.length) return;
      if (quiet === null || quiet >= 20_000) await sync();
      return;
    }
    const every = ctx.setting<string>("syncMinutes");
    if (quiet !== null && quiet < 20_000) return;
    const now = Date.now();
    if (every !== "auto") {
      const minutes = Number(every);
      if (minutes > 0 && now - lastTry >= minutes * 60_000) await sync();
      return;
    }
    if (quiet !== null && quiet >= 30_000) {
      await sync();
      return;
    }
    if (now - lastCheck < 60_000) return;
    lastCheck = now;
    const branch = (await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim() || "main";
    if ((await git("fetch", "-q", "origin")).code !== 0) return;
    const count = async (range: string) =>
      Number((await git("rev-list", "--count", range)).stdout.trim());
    const [behind, ahead] = await Promise.all([
      count(`HEAD..origin/${branch}`),
      count(`origin/${branch}..HEAD`),
    ]);
    // Teammates' changes to take, or commits made outside Anur, as by an agent's `git commit`, to send.
    if (behind > 0 || ahead > 0) await sync();
    // Nothing to take and nothing to send: this folder matches GitHub as of now.
    else if (ahead === 0 && quiet === null) {
      lastSync = now;
      await report();
    }
  }
  /** Which files still have markers, said at once: the last choice made shows as Resolved. */
  async function settled() {
    if (phase.kind !== "conflicts" || syncing) return;
    const open = await unresolved();
    // A sync may have started or finished while git answered.
    const now = phaseNow();
    if (now.kind !== "conflicts" || syncingNow()) return;
    if (open.join("\n") !== now.files.join("\n")) await report({ kind: "conflicts", files: open });
  }
  const schedule = () => {
    stopTimer?.();
    stopTimer = null;
    const every = ctx.setting<string>("syncMinutes");
    if (every === "auto" || Number(every) > 0) stopTimer = ctx.every(15_000, tick);
  };

  /** Every conflict settled as one side, the rest of the merge kept; then the merge finishes and syncs. */
  async function keepAll(keep: "ours" | "theirs"): Promise<string> {
    const files = await unresolved();
    for (const f of files) {
      const at = path.join(ctx.folder, f);
      await writeFile(at, keepSide(await readFile(at, "utf8"), keep));
    }
    ctx.filesChanged();
    paused = false;
    return sync();
  }

  /** Back to before the pull that clashed; nothing syncs by itself until Sync now. */
  async function undoPull(): Promise<string> {
    const r = await git("merge", "--abort");
    if (r.code !== 0) return r.stderr.trim() || "There's no pull to undo.";
    ctx.filesChanged();
    paused = true;
    await report({ kind: "synced" });
    return "Back to before that pull. Your changes are kept; Sync now when you're ready to try again.";
  }
  schedule();
  // While a conflict is open, a choice on the page shows within 2 s, not at the next 15 s tick.
  ctx.every(2_000, settled);
  // The item's "2m ago" stays fresh.
  ctx.every(60_000, () => report());
  ctx.onQuit(async () => {
    if (ctx.setting<boolean>("pushOnQuit") && origin) await sync();
  });
  void (async () => {
    twoSyncers = await obsidianGitOn(ctx.folder);
    if (twoSyncers)
      ctx.notify(
        "Obsidian Git also syncs this folder. Two syncers make twice the merges: turn one off.",
        "warn",
      );
    // On for a folder that isn't a repo: it becomes one, on this Mac only.
    if (!(await ensureRepo()) && stuck()) return;
    const url = await remote();
    if (url && ctx.setting<boolean>("pullOnOpen")) await sync();
    else await report({ kind: url ? "synced" : "local" });
  })();

  return {
    actions: {
      createRepo,
      syncNow: () => {
        paused = false;
        return sync();
      },
      pullNow: () => sync({ push: false }),
      keepMine: () => keepAll("ours"),
      keepTheirs: () => keepAll("theirs"),
      undoPull,
    },
    settingsChanged: () => {
      schedule();
      void report();
    },
    stop: () => {
      stopTimer?.();
      ctx.status(null);
    },
  };
}

/** What to do when `gh` fails its first call: install it when it isn't there, else sign in. */
export function ghNeeds(r: { stderr: string }): string {
  return /\bspawn gh\b.*\bENOENT\b/.test(r.stderr)
    ? "Install GitHub's command line tool first, from https://cli.github.com. Then, in Terminal, run `gh auth login` and try again."
    : "Sign in to GitHub first: in Terminal, run `gh auth login`, then try again.";
}

/** Open from GitHub: your repos and ones shared with you, cloned into a new folder. */
export const openFrom: OpenFrom = {
  async list(run) {
    const out = new Map<string, OpenFromItem & { at: string }>();
    const add = (name: string, priv: boolean, at: string, why: string) => {
      if (!out.has(name))
        out.set(name, {
          id: name,
          label: name,
          detail: `${priv ? "private" : "public"} · ${why}`,
          at,
        });
    };
    const mine = await run("gh", [
      "repo",
      "list",
      "--limit",
      "100",
      "--json",
      "nameWithOwner,isPrivate,updatedAt",
    ]);
    if (mine.code !== 0) throw new Error(ghNeeds(mine));
    for (const r of JSON.parse(mine.stdout || "[]") as {
      nameWithOwner: string;
      isPrivate: boolean;
      updatedAt: string;
    }[])
      add(r.nameWithOwner, r.isPrivate, r.updatedAt, "yours");
    const shared = await run("gh", [
      "api",
      "user/repos?affiliation=collaborator,organization_member&per_page=100&sort=updated",
    ]);
    if (shared.code === 0)
      for (const r of JSON.parse(shared.stdout || "[]") as {
        full_name: string;
        private: boolean;
        updated_at: string;
      }[])
        add(r.full_name, r.private, r.updated_at, "shared with you");
    return [...out.values()]
      .sort((a, b) => b.at.localeCompare(a.at))
      .map(({ id, label, detail }) => ({ id, label, detail }));
  },
  async open(run, id, dest) {
    const r = await run("gh", ["repo", "clone", id, dest], { timeoutMs: 600_000 });
    return r.code === 0 ? null : r.stderr.trim() || "GitHub didn't clone it.";
  },
};
