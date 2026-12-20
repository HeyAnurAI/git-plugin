import { execFile } from "node:child_process";
import type { PluginContext } from "@anur/plugin-api";

type RunResult = Awaited<ReturnType<PluginContext["run"]>>;

/** Runs a program as Anur's runtime does for a plugin, never throwing for a non-zero exit. */
export function runWith(pathEnv: () => Promise<string>): PluginContext["run"] {
  return async (cmd, args, opts = {}) => {
    const PATH = await pathEnv();
    return new Promise<RunResult>((resolve) => {
      execFile(
        cmd,
        args,
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs ?? 120_000,
          env: { ...process.env, PATH, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
          maxBuffer: 16 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : err
                ? 1
                : 0;
          resolve({ code, stdout, stderr: stderr || (err && !stdout ? err.message : "") });
        },
      );
    });
  };
}
