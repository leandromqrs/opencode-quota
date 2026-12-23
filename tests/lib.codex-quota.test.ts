import assert from "node:assert/strict";
import { it } from "vite-plus/test";
import { codexWindows, queryCodexQuota } from "../src/lib/codex-quota.js";

it("maps only recognized provider windows and preserves resets", () => {
  const windows = codexWindows({
    rateLimits: {
      primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 2000000000 },
      secondary: { usedPercent: 102, windowDurationMins: 10080, resetsAt: null },
    },
  });
  assert.equal(windows?.hourly?.percentRemaining, 77);
  assert.equal(windows?.hourly?.resetTimeIso, "2033-05-18T03:33:20.000Z");
  assert.equal(windows?.weekly?.percentRemaining, 0);
  assert.equal(
    codexWindows({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 9 } } }),
    null,
  );
});

it("returns a fixed error for a missing executable", async () => {
  assert.deepEqual(await queryCodexQuota({ command: "/not/a/real/codex", timeoutMs: 300 }), {
    success: false,
    error: "Codex CLI quota unavailable",
  });
});

it("prefers the Codex-specific limits and does not duplicate a window", () => {
  const windows = codexWindows({
    rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 0, windowDurationMins: 43800 },
        secondary: { usedPercent: 50, windowDurationMins: 43800 },
      },
    },
  });
  assert.deepEqual(windows, { monthly: { percentRemaining: 100 } });
});

it("terminates a stalled child on timeout", async () => {
  const start = Date.now();
  const result = await queryCodexQuota({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    timeoutMs: 100,
  });
  assert.deepEqual(result, { success: false, error: "Codex CLI quota unavailable" });
  assert.ok(Date.now() - start < 3000);
});

it("uses the app-server protocol and handles split JSON lines", async () => {
  const script = `let b=''; process.stdin.on('data', x => { b+=x; let i; while((i=b.indexOf('\\n'))>=0){const s=b.slice(0,i);b=b.slice(i+1);const m=JSON.parse(s); if(m.id===1)process.stdout.write(JSON.stringify({id:1,result:{}})+'\\n'); if(m.id===2){const o=JSON.stringify({id:2,result:{rateLimits:{primary:{usedPercent:35,windowDurationMins:300,resetsAt:null}}}})+'\\n'; process.stdout.write(o.slice(0,8));process.stdout.write(o.slice(8));}}});`;
  const result = await queryCodexQuota({
    command: process.execPath,
    args: ["-e", script],
    timeoutMs: 3000,
  });
  assert.equal(result.success, true);
  if (!result.success) throw new Error(result.error);
  assert.equal(result.windows.hourly?.percentRemaining, 65);
});
