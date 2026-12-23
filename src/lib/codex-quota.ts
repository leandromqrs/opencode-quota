import { spawn, type ChildProcessByStdio } from "node:child_process";
import { homedir } from "node:os";
import type { Readable, Writable } from "node:stream";
import type { OpenAIResult } from "./openai.js";

const FAILURE = Object.freeze({ success: false, error: "Codex CLI quota unavailable" } as const);
const WINDOW_TYPES = new Map<number, "hourly" | "weekly" | "monthly">([
  [300, "hourly"],
  [10080, "weekly"],
  [43800, "monthly"],
]);
type CodexWindows = Extract<OpenAIResult, { success: true }>["windows"];
type CodexQuotaResult = { success: true; windows: CodexWindows } | typeof FAILURE;
type CodexWindow = { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown };
type CodexSnapshot = { primary?: CodexWindow; secondary?: CodexWindow };
type CodexRateLimits = {
  rateLimitsByLimitId?: { codex?: CodexSnapshot };
  rateLimits?: CodexSnapshot;
};

export function codexWindows(result: unknown): CodexWindows | null {
  const data = result as CodexRateLimits | null | undefined;
  const snapshot = data?.rateLimitsByLimitId?.codex ?? data?.rateLimits;
  if (!snapshot || typeof snapshot !== "object") return null;
  const windows: CodexWindows = {};
  for (const window of [snapshot.primary, snapshot.secondary]) {
    const kind =
      typeof window?.windowDurationMins === "number"
        ? WINDOW_TYPES.get(window.windowDurationMins)
        : undefined;
    if (
      !kind ||
      typeof window?.usedPercent !== "number" ||
      !Number.isFinite(window.usedPercent) ||
      windows[kind]
    )
      continue;
    const value: { percentRemaining: number; resetTimeIso?: string } = {
      percentRemaining: Math.max(0, Math.min(100, 100 - window.usedPercent)),
    };
    if (
      typeof window.resetsAt === "number" &&
      Number.isFinite(window.resetsAt) &&
      window.resetsAt > 0
    ) {
      const date = new Date(window.resetsAt * 1000);
      if (Number.isFinite(date.getTime())) value.resetTimeIso = date.toISOString();
    }
    windows[kind] = value;
  }
  return Object.keys(windows).length ? windows : null;
}

export function queryCodexQuota({
  timeoutMs = 10000,
  command = "codex",
  args = [
    "-c",
    'chatgpt_base_url="https://chatgpt.com/backend-api/"',
    "app-server",
    "--listen",
    "stdio://",
  ],
}: { timeoutMs?: number; command?: string; args?: string[] } = {}): Promise<CodexQuotaResult> {
  return new Promise((resolve) => {
    let child: ChildProcessByStdio<Writable, Readable, null> | undefined;
    let done = false;
    let buffer = "";
    let stage = 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CodexQuotaResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) {
        child.stdin.destroy();
        child.stdout.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      resolve(result);
    };
    try {
      const env = { ...process.env };
      for (const key of Object.keys(env))
        if (/^(https?_proxy|all_proxy)$/i.test(key)) delete env[key];
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        cwd: homedir(),
        env,
      });
      timer = setTimeout(() => finish(FAILURE), Math.max(1, Math.min(timeoutMs || 10000, 30000)));
      child.on("error", () => finish(FAILURE));
      child.on("exit", () => finish(FAILURE));
      child.stdin.on("error", () => finish(FAILURE));
      child.stdout.on("error", () => finish(FAILURE));
      const send = (message: unknown) => child?.stdin.write(`${JSON.stringify(message)}\n`);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 1024 * 1024) return finish(FAILURE);
        while (!done) {
          const end = buffer.indexOf("\n");
          if (end === -1) break;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let message: { id?: unknown; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            return finish(FAILURE);
          }
          if (stage === 1 && message.id === 1) {
            if (!message.result || message.error) return finish(FAILURE);
            stage = 2;
            send({ method: "initialized", params: {} });
            send({
              id: 2,
              method: "account/rateLimits/read",
              params: { excludeResetCreditDetails: true },
            });
          } else if (stage === 2 && message.id === 2) {
            const windows = !message.error && codexWindows(message.result);
            return finish(windows ? { success: true, windows } : FAILURE);
          }
        }
      });
      send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "opencode_quota", title: null, version: "1.0.0" },
          capabilities: null,
        },
      });
    } catch {
      finish(FAILURE);
    }
  });
}
