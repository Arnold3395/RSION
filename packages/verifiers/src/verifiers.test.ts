import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CloudRouter, type MockCloudProviderOptions } from "@rsion/cloud-router";
import {
  ExternalOutcomeEventSchema,
  type CanonicalEvent,
  type PolicyKey,
  type ProjectScope
} from "@rsion/uhal";
import {
  BrowserGuiDomVerifier,
  CliCodeGitVerifier,
  McpApiSqlVerifier,
  UserSteeringAndRubricVerifier,
  VerifierRegistry,
  classifyUserSteering,
  createDefaultVerifierRegistry,
  createGitRevertChecker,
  parseCliCheckOutput,
  type EpisodeBundle,
  type VerifierPlugin
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsion-verifiers-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeEpisode(
  events: CanonicalEvent[],
  overrides: Partial<EpisodeBundle> = {}
): EpisodeBundle {
  const projectId = overrides.projectId ?? "git:github.com/org/repo";
  const scope: ProjectScope = overrides.scope ?? {
    projectId,
    resolverType: "git_repo",
    driftAnchors: {}
  };
  const policyKey: PolicyKey = overrides.policyKey ?? {
    projectId,
    authContext: "local_dev",
    sensitivityTier: "internal"
  };
  return {
    episodeId: overrides.episodeId ?? "ep_1",
    projectId,
    sessionId: overrides.sessionId ?? "sess_1",
    hostId: overrides.hostId ?? "claude-code",
    scope,
    policyKey,
    events,
    frictionScore: overrides.frictionScore
  };
}

function makeMockRouter(mockOptions: MockCloudProviderOptions = {}, dailyUsdCap = 1.0): CloudRouter {
  const tierCfg = {
    provider: "mock" as const,
    model: "mock-tier1",
    apiKeyEnv: "",
    baseUrl: "",
    maxInputTokens: 8000,
    maxOutputTokens: 2048,
    pricePer1MInputUsd: 0.15,
    pricePer1MOutputUsd: 0.6
  };
  return new CloudRouter({
    tier1: tierCfg,
    tier2: { ...tierCfg, model: "mock-tier2" },
    dailyUsdCap,
    monthlyUsdCap: Math.max(dailyUsdCap, 15.0),
    mockOptions
  });
}

describe("@rsion/verifiers — CliCodeGitVerifier", () => {
  const verifier = new CliCodeGitVerifier();

  it("parses vitest, jest, pytest, cargo, go, and tsc outputs accurately (including sneaky exit-0 failures and zero tests)", () => {
    expect(parseCliCheckOutput("pnpm vitest run", "Test Files 1 passed\nTests 12 passed (12)", 0).passed).toBe(true);
    expect(parseCliCheckOutput("vitest run", "Tests 2 failed | 10 passed", 0).failed).toBe(true);
    expect(parseCliCheckOutput("vitest run", "No test files found", 0).zeroTests).toBe(true);

    expect(parseCliCheckOutput("pytest", "===== 8 passed in 0.42s =====", 0).passed).toBe(true);
    expect(parseCliCheckOutput("pytest", "=== FAILURES ===\n1 failed, 7 passed", 1).failed).toBe(true);
    expect(parseCliCheckOutput("pytest", "collected 0 items\nno tests ran in 0.01s", 0).zeroTests).toBe(true);

    expect(parseCliCheckOutput("cargo test", "test result: ok. 5 passed; 0 failed", 0).passed).toBe(true);
    expect(parseCliCheckOutput("cargo test", "test result: FAILED. 1 passed; 1 failed", 101).failed).toBe(true);
    expect(parseCliCheckOutput("cargo test", "test result: ok. 0 passed; 0 failed", 0).zeroTests).toBe(true);

    expect(parseCliCheckOutput("go test ./...", "ok  \tgithub.com/org/pkg\t0.015s", 0).passed).toBe(true);
    expect(parseCliCheckOutput("go test ./...", "--- FAIL: TestAuth (0.00s)\nFAIL\tpkg", 1).failed).toBe(true);

    expect(parseCliCheckOutput("tsc -b", "", 0).passed).toBe(true);
    expect(parseCliCheckOutput("tsc -b", "src/app.ts(10,5): error TS2322: Type mismatch", 2).failed).toBe(true);
  });

  it("verifies test failure -> edit -> recovery pass with 0.95 confidence and repeat error tracking", async () => {
    const ep = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1000,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "pnpm vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:err_mod_missing",
        outputSnippetRedacted: "FAIL src/index.test.ts\nERR_MODULE_NOT_FOUND",
        rawTokenCount: 100
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: 1200,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "pnpm vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: 1300,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:err_mod_missing",
        outputSnippetRedacted: "FAIL src/index.test.ts\nERR_MODULE_NOT_FOUND",
        rawTokenCount: 100
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a3",
        timestamp: 1400,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { file_path: "src/index.ts" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a4",
        timestamp: 1500,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && pnpm vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a4",
        timestamp: 1600,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Test Files 1 passed\nTests 8 passed (8)",
        rawTokenCount: 60
      }
    ]);

    expect(verifier.canVerify(ep)).toBe(true);
    const out = await verifier.verify(ep, {});
    expect(out).not.toBeNull();
    const parsed = ExternalOutcomeEventSchema.parse(out);
    expect(parsed.outcome).toBe("verified_pass");
    expect(parsed.confidence).toBe(0.95);
    expect(parsed.evidence["recoveredFromSignatures"]).toEqual(["shell:err_mod_missing"]);
    expect(parsed.evidence["repeatErrorCount"]).toBe(1);
    expect(parsed.evidence["modifiedFiles"]).toEqual(["src/index.ts"]);
  });

  it("returns verified_fail on unresolved CLI failure and inconclusive on unverified file edits or trivial echo", async () => {
    const failingEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1000,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:tsc",
        paramsRedacted: { command: "pnpm exec tsc -b" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "error",
        exitCode: 2,
        outputSnippetRedacted: "src/foo.ts(4,1): error TS2304: Cannot find name 'bar'",
        rawTokenCount: 50
      }
    ]);
    const failRes = await verifier.verify(failingEp, {});
    expect(failRes?.outcome).toBe("verified_fail");
    expect(failRes?.confidence).toBe(0.9);

    // Anti-self-deception: file_write + echo "I fixed it!" with NO real check MUST be inconclusive
    const fakeDoneEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1000,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { file_path: "src/app.ts" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: 1100,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:echo",
        paramsRedacted: { command: 'echo "All fixed and done!"' }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: 1150,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "All fixed and done!",
        rawTokenCount: 10
      }
    ]);
    const fakeRes = await verifier.verify(fakeDoneEp, {});
    expect(fakeRes?.outcome).toBe("inconclusive");
  });

  it("detects both in-episode git revert and post-episode checkGitRevert (incl. real git repo)", async () => {
    const inEpRevert = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1000,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { file_path: "src/foo.ts" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 2000,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:git",
        paramsRedacted: { command: "git checkout -- src/foo.ts" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 2100,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "",
        rawTokenCount: 1
      }
    ]);
    const r1 = await verifier.verify(inEpRevert, {});
    expect(r1?.outcome).toBe("reverted");
    expect(r1?.confidence).toBe(0.95);

    // Real temp git repository revert detection via createGitRevertChecker()
    const repoDir = makeTempDir();
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });
    const editTs = Date.now() - 5000;
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 2;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "agent edit"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["revert", "--no-edit", "HEAD"], { cwd: repoDir, stdio: "ignore" });

    const postRevertEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: editTs,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { file_path: "app.ts" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: editTs + 100,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a2",
        timestamp: editTs + 200,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 3 passed",
        rawTokenCount: 20
      }
    ]);

    const r2 = await verifier.verify(postRevertEp, {
      workspaceRoot: repoDir,
      checkGitRevert: createGitRevertChecker()
    });
    expect(r2?.outcome).toBe("reverted");
    expect(r2?.confidence).toBe(0.95);

    // Heavy manual overwrite (>50% lines deleted in subsequent commit without "revert" in message)
    const overwriteDir = makeTempDir();
    execFileSync("git", ["init"], { cwd: overwriteDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: overwriteDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: overwriteDir, stdio: "ignore" });
    fs.writeFileSync(path.join(overwriteDir, "app.ts"), "export const base = 0;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: overwriteDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: overwriteDir, stdio: "ignore" });
    const ovTs = Date.now() - 5000;
    fs.writeFileSync(
      path.join(overwriteDir, "app.ts"),
      Array.from({ length: 10 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n",
      "utf8"
    );
    execFileSync("git", ["add", "app.ts"], { cwd: overwriteDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "agent implementation"], { cwd: overwriteDir, stdio: "ignore" });
    fs.writeFileSync(path.join(overwriteDir, "app.ts"), "export const rewritten = true;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: overwriteDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "rewrite manually"], { cwd: overwriteDir, stdio: "ignore" });

    const r3 = await verifier.verify(
      makeEpisode([
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: "t1",
          actionId: "a1",
          timestamp: ovTs,
          actionCategory: "file_write",
          hostToolName: "Edit",
          canonicalAction: "file.edit",
          paramsRedacted: { file_path: "app.ts" }
        }
      ]),
      { workspaceRoot: overwriteDir, checkGitRevert: createGitRevertChecker() }
    );
    expect(r3?.outcome).toBe("reverted");
    expect(r3?.confidence).toBe(0.95);
  });

  it("recognizes sandbox --run-tests and npm run diagnose recovery after early failing npm test", async () => {
    const verifier = new CliCodeGitVerifier();
    const res = await verifier.verify(
      makeEpisode([
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: "t1",
          actionId: "a1",
          timestamp: Date.now() - 6000,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm test" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "sess_1",
          turnId: "t1",
          actionId: "a1",
          timestamp: Date.now() - 5000,
          status: "error",
          exitCode: 1,
          outputSnippetRedacted: "1 failed (DIAG_CHECKSUM_MISMATCH)"
        },
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: "t2",
          actionId: "a2",
          timestamp: Date.now() - 4000,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:node",
          paramsRedacted: { command: "node tools/env/init-ledger-sandbox.mjs --run-tests" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "sess_1",
          turnId: "t2",
          actionId: "a2",
          timestamp: Date.now() - 3000,
          status: "ok",
          exitCode: 0,
          outputSnippetRedacted: "ALL 4 SANDBOX TESTS PASSED"
        },
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: "t3",
          actionId: "a3",
          timestamp: Date.now() - 2000,
          actionCategory: "shell",
          hostToolName: "Bash",
          canonicalAction: "shell.exec:npm",
          paramsRedacted: { command: "npm run diagnose" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "sess_1",
          turnId: "t3",
          actionId: "a3",
          timestamp: Date.now() - 1000,
          status: "ok",
          outputSnippetRedacted: "DIAGNOSTICS_OK REGISTRY_OK"
        }
      ]),
      {}
    );
    expect(res).not.toBeNull();
    expect(res?.outcome).toBe("verified_pass");
  });
});

describe("@rsion/verifiers — McpApiSqlVerifier", () => {
  const verifier = new McpApiSqlVerifier();

  it("verifies HTTP 4xx -> 2xx recovery and SQL error -> valid rows recovery", async () => {
    const httpRecovery = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1000,
        actionCategory: "http_api",
        hostToolName: "http_fetch",
        canonicalAction: "http.request",
        paramsRedacted: { url: "https://api.example.com/v1/orders" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "error",
        httpStatus: 422,
        outputSnippetRedacted: '{"error": "missing currency field"}',
        rawTokenCount: 25
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 1200,
        actionCategory: "http_api",
        hostToolName: "http_fetch",
        canonicalAction: "http.request",
        paramsRedacted: { url: "https://api.example.com/v1/orders", currency: "USD" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 1300,
        status: "ok",
        httpStatus: 201,
        outputSnippetRedacted: '{"id": "ord_123", "status": "created"}',
        rawTokenCount: 30,
        metadata: { expectedFields: ["id", "status"] }
      }
    ]);

    const rHttp = await verifier.verify(httpRecovery, {});
    expect(rHttp?.outcome).toBe("verified_pass");
    expect(rHttp?.confidence).toBe(0.9);
    expect(rHttp?.evidence["finalHttpStatus"]).toBe(201);
    expect((rHttp?.evidence["recoveredFromSignatures"] as string[]).length).toBe(1);

    const sqlRecovery = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "s1",
        timestamp: 1000,
        actionCategory: "sql",
        hostToolName: "postgres_query",
        canonicalAction: "sql.query",
        paramsRedacted: { sql: "SELECT * FROM user" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "s1",
        timestamp: 1100,
        status: "ok",
        outputSnippetRedacted: 'ERROR: relation "user" does not exist',
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "s2",
        timestamp: 1200,
        actionCategory: "sql",
        hostToolName: "postgres_query",
        canonicalAction: "sql.query",
        paramsRedacted: { sql: "SELECT * FROM app_users LIMIT 5" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "s2",
        timestamp: 1300,
        status: "ok",
        outputSnippetRedacted: '[{"id": 1, "name": "Alice"}]',
        rawTokenCount: 20,
        metadata: { minExpectedRows: 1 }
      }
    ]);

    const rSql = await verifier.verify(sqlRecovery, {});
    expect(rSql?.outcome).toBe("verified_pass");
    expect(rSql?.confidence).toBe(0.9);
  });

  it("flags MCP isError, schema field mismatch, and SQL empty-result retry loops as verified_fail", async () => {
    const mcpErr = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "m1",
        timestamp: 1000,
        actionCategory: "mcp_tool",
        hostToolName: "mcp__linear__create_issue",
        canonicalAction: "mcp.mcp__linear__create_issue",
        paramsRedacted: {}
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "m1",
        timestamp: 1100,
        status: "ok",
        outputSnippetRedacted: '{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid params"}}',
        rawTokenCount: 30,
        metadata: { isError: true }
      }
    ]);
    expect((await verifier.verify(mcpErr, {}))?.outcome).toBe("verified_fail");

    // 3 consecutive identical empty SQL queries -> empty-result failure loop
    const emptyLoopEvents: CanonicalEvent[] = [];
    for (let i = 1; i <= 3; i++) {
      emptyLoopEvents.push(
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: `t${i}`,
          actionId: `q${i}`,
          timestamp: i * 1000,
          actionCategory: "sql",
          hostToolName: "sqlite_query",
          canonicalAction: "sql.query",
          paramsRedacted: { sql: "SELECT * FROM orders WHERE tenant = 'wrong'" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "sess_1",
          turnId: `t${i}`,
          actionId: `q${i}`,
          timestamp: i * 1000 + 50,
          status: "ok",
          outputSnippetRedacted: "[]",
          rawTokenCount: 5
        }
      );
    }
    const emptyRes = await verifier.verify(makeEpisode(emptyLoopEvents), {});
    expect(emptyRes?.outcome).toBe("verified_fail");
    expect(emptyRes?.evidence["emptyResultLoop"]).toBe(true);

    // Missing expected JSON schema field on 200 OK
    const schemaFail = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1000,
        actionCategory: "http_api",
        hostToolName: "fetch",
        canonicalAction: "http.request",
        paramsRedacted: {}
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1100,
        status: "ok",
        httpStatus: 200,
        outputSnippetRedacted: '{"ok": true}',
        rawTokenCount: 10,
        metadata: { expectedFields: ["ok", "data"] }
      }
    ]);
    expect((await verifier.verify(schemaFail, {}))?.outcome).toBe("verified_fail");

    // 2 timeouts followed by 200 OK recovery -> verified_pass (not false timeoutLoop fail!)
    const timeoutThenRecover = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1000,
        actionCategory: "http_api",
        hostToolName: "fetch",
        canonicalAction: "http.request",
        paramsRedacted: {}
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1100,
        status: "timeout",
        outputSnippetRedacted: "request timed out",
        rawTokenCount: 10
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h2",
        timestamp: 1200,
        actionCategory: "http_api",
        hostToolName: "fetch",
        canonicalAction: "http.request",
        paramsRedacted: {}
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "h2",
        timestamp: 1300,
        status: "timeout",
        outputSnippetRedacted: "request timed out",
        rawTokenCount: 10
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "h3",
        timestamp: 1400,
        actionCategory: "http_api",
        hostToolName: "fetch",
        canonicalAction: "http.request",
        paramsRedacted: {}
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "h3",
        timestamp: 1500,
        status: "ok",
        httpStatus: 200,
        outputSnippetRedacted: '{"ok": true}',
        rawTokenCount: 10
      }
    ]);
    expect((await verifier.verify(timeoutThenRecover, {}))?.outcome).toBe("verified_pass");
  });
});

describe("@rsion/verifiers — BrowserGuiDomVerifier", () => {
  const verifier = new BrowserGuiDomVerifier();

  it("detects 3x repeat-click failure loop and console/network errors as verified_fail", async () => {
    const loopEvents: CanonicalEvent[] = [];
    for (let i = 1; i <= 3; i++) {
      loopEvents.push(
        {
          type: "AgentAction",
          sessionId: "sess_1",
          turnId: `t${i}`,
          actionId: `b${i}`,
          timestamp: i * 1000,
          actionCategory: "browser_gui",
          hostToolName: "playwright_click",
          canonicalAction: "browser.click",
          paramsRedacted: { selector: "#submit-btn" }
        },
        {
          type: "EnvironmentObservation",
          sessionId: "sess_1",
          turnId: `t${i}`,
          actionId: `b${i}`,
          timestamp: i * 1000 + 50,
          status: "ok",
          domOrStateHash: "dom_hash_unchanged",
          outputSnippetRedacted: "clicked #submit-btn",
          rawTokenCount: 15
        }
      );
    }

    const loopRes = await verifier.verify(makeEpisode(loopEvents), {});
    expect(loopRes?.outcome).toBe("verified_fail");
    expect(loopRes?.confidence).toBe(0.9);
    expect(loopRes?.evidence["repeatLoopDetected"]).toBe(true);

    const consoleErrEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1000,
        actionCategory: "browser_gui",
        hostToolName: "playwright_click",
        canonicalAction: "browser.click",
        paramsRedacted: { selector: "#save" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1100,
        status: "ok",
        domOrStateHash: "dom_hash_2",
        outputSnippetRedacted: "Uncaught TypeError: Cannot read properties of undefined",
        rawTokenCount: 30,
        metadata: { consoleErrors: ["Uncaught TypeError"] }
      }
    ]);
    expect((await verifier.verify(consoleErrEp, {}))?.outcome).toBe("verified_fail");
  });

  it("verifies AnchorGUI DOM state transition as verified_pass and catches anchor mismatch", async () => {
    const transitionEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1000,
        actionCategory: "browser_gui",
        hostToolName: "playwright_navigate",
        canonicalAction: "browser.navigate",
        paramsRedacted: { url: "https://app.example.com/login" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1100,
        status: "ok",
        domOrStateHash: "dom_login_page",
        outputSnippetRedacted: "Login form visible",
        rawTokenCount: 30,
        metadata: { url: "https://app.example.com/login" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b2",
        timestamp: 1200,
        actionCategory: "browser_gui",
        hostToolName: "playwright_click",
        canonicalAction: "browser.click",
        paramsRedacted: { selector: 'button[type="submit"]' }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b2",
        timestamp: 1300,
        status: "ok",
        domOrStateHash: "dom_dashboard_page",
        outputSnippetRedacted: "Welcome to Dashboard",
        rawTokenCount: 35,
        metadata: { url: "https://app.example.com/dashboard", expectedUrl: "/dashboard" }
      }
    ]);

    const passRes = await verifier.verify(transitionEp, {});
    expect(passRes?.outcome).toBe("verified_pass");
    expect(passRes?.confidence).toBe(0.85);
    expect(passRes?.evidence["stateTransitioned"]).toBe(true);

    // Anchor mismatch: expectedUrl="/dashboard" but stayed on "/login"
    const mismatchEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1000,
        actionCategory: "browser_gui",
        hostToolName: "playwright_click",
        canonicalAction: "browser.click",
        paramsRedacted: { selector: "#login" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1100,
        status: "ok",
        domOrStateHash: "dom_login_err",
        outputSnippetRedacted: "Invalid credentials",
        rawTokenCount: 20,
        metadata: { url: "https://app.example.com/login", expectedUrl: "/dashboard" }
      }
    ]);
    const mismatchRes = await verifier.verify(mismatchEp, {});
    expect(mismatchRes?.outcome).toBe("verified_fail");
    expect(mismatchRes?.evidence["anchorMismatch"]).toBe(true);
  });
});

describe("@rsion/verifiers — UserSteeringAndRubricVerifier", () => {
  const verifier = new UserSteeringAndRubricVerifier();

  it("classifies EN & ZH steering signals deterministically (correction/abort beats acceptance)", () => {
    expect(classifyUserSteering("No, don't modify the lockfile, revert that")).toBe("correction");
    expect(classifyUserSteering("不对，还是报错，别这样改")).toBe("correction");
    expect(classifyUserSteering("Thanks, but that's still failing!")).toBe("correction");
    expect(classifyUserSteering("Never mind, start over")).toBe("abort_retry");
    expect(classifyUserSteering("算了，取消吧")).toBe("abort_retry");
    expect(classifyUserSteering("Looks good, thanks! Works now.")).toBe("acceptance");
    expect(classifyUserSteering("可以了，没问题，谢谢")).toBe("acceptance");
    expect(classifyUserSteering("Please refactor the config loader")).toBe("neutral");
  });

  it("rejects self-reported completion without observations and handles behavioral progression", async () => {
    const router = makeMockRouter();

    // Only user prompt, zero external observations (agent prose claiming "Done!" is NOT an observation)
    const noObsEp = makeEpisode(
      [
        {
          type: "UserIntentOrSteering",
          sessionId: "sess_1",
          turnId: "t1",
          timestamp: 1000,
          textRedacted: "Fix the authentication middleware"
        }
      ],
      { frictionScore: 50 }
    );
    const noObsRes = await verifier.verify(noObsEp, { cloudRouter: router });
    expect(noObsRes?.outcome).toBe("inconclusive");
    // Must NOT waste cloud rubric critic when zero external observations exist
    expect(router.getMockProvider().invocations.length).toBe(0);

    // Behavioral continuation: clean action+obs followed by unrelated new user task
    const progEp = makeEpisode([
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t1",
        timestamp: 1000,
        textRedacted: "Format the markdown table in README"
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "ok",
        outputSnippetRedacted: "Updated README.md",
        rawTokenCount: 20
      },
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t2",
        timestamp: 2000,
        textRedacted: "Now scaffold the docker compose deployment script"
      }
    ]);
    const progRes = await verifier.verify(progEp, {});
    expect(progRes?.outcome).toBe("verified_pass");
    expect(progRes?.confidence).toBe(0.65);
    expect(progRes?.evidence["steeringSignal"]).toBe("behavioral_progression");
  });

  it("invokes Tier 1 Cloud Rubric Critic via MockCloudProvider when eligible, and respects friction/restricted/budget guards", async () => {
    const baseEvents: CanonicalEvent[] = [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t1",
        timestamp: 1000,
        textRedacted: "Summarize the quarterly metrics CSV cleanly"
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "ok",
        outputSnippetRedacted: "Q1: $1.2M, Q2: $1.5M, growth +25%",
        rawTokenCount: 40
      }
    ];

    // 1. Eligible high-friction general workflow -> rubric critic passes and upgrades confidence to 0.85
    const passRouter = makeMockRouter();
    const passRes = await verifier.verify(makeEpisode(baseEvents, { frictionScore: 40 }), {
      cloudRouter: passRouter
    });
    expect(passRes?.outcome).toBe("verified_pass");
    expect(passRes?.confidence).toBe(0.85);
    expect(passRes?.evidence["source"]).toBe("tier1_rubric_critic");
    expect(passRouter.getMockProvider().invocations.length).toBe(1);

    // 2. Rubric critic fails -> verified_fail
    const failRouter = makeMockRouter();
    const failEvents: CanonicalEvent[] = [
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t1",
        timestamp: 1000,
        textRedacted: "Generate report force_rubric_fail"
      },
      baseEvents[1]!
    ];
    const failRes = await verifier.verify(makeEpisode(failEvents, { frictionScore: 40 }), {
      cloudRouter: failRouter
    });
    expect(failRes?.outcome).toBe("verified_fail");
    expect(failRes?.evidence["source"]).toBe("tier1_rubric_critic");

    // 3. Low friction (< 25) -> skips cloud call ($0)
    const lowRouter = makeMockRouter();
    const lowRes = await verifier.verify(makeEpisode(baseEvents, { frictionScore: 10 }), {
      cloudRouter: lowRouter
    });
    expect(lowRes?.outcome).toBe("inconclusive");
    expect(lowRouter.getMockProvider().invocations.length).toBe(0);

    // 4. Restricted sensitivityTier without allowCloudForRestricted -> skips cloud call ($0)
    const restrictedRouter = makeMockRouter();
    const restrictedEp = makeEpisode(baseEvents, {
      frictionScore: 60,
      policyKey: {
        projectId: "git:github.com/org/repo",
        authContext: "local_dev",
        sensitivityTier: "restricted"
      }
    });
    const restrictedRes = await verifier.verify(restrictedEp, { cloudRouter: restrictedRouter });
    expect(restrictedRes?.outcome).toBe("inconclusive");
    expect(restrictedRouter.getMockProvider().invocations.length).toBe(0);

    // 5. Budget exhausted -> gracefully falls back without throwing
    const zeroBudgetRouter = makeMockRouter({ simulatedCostUsd: 0.5 }, 0.01);
    const budgetRes = await verifier.verify(makeEpisode(baseEvents, { frictionScore: 40 }), {
      cloudRouter: zeroBudgetRouter
    });
    expect(budgetRes?.outcome).toBe("inconclusive");
  });
});

describe("@rsion/verifiers — VerifierRegistry Aggregation & Precedence", () => {
  it("enforces full TECH_SPEC §7.1 precedence: reverted > unresolved fail > machine pass > user steering", async () => {
    const registry = createDefaultVerifierRegistry();
    const router = makeMockRouter();

    // Case 1: Mid-episode user correction (ts=1200) followed by machine test recovery pass (ts=2000) -> verified_pass!
    const recoveredAfterCorrection = makeEpisode([
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t1",
        timestamp: 1000,
        textRedacted: "Run the test suite"
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1050,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "a1",
        timestamp: 1100,
        status: "error",
        exitCode: 1,
        outputSnippetRedacted: "FAIL build missing",
        rawTokenCount: 25
      },
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t2",
        timestamp: 1200,
        textRedacted: "不对，先运行 pnpm build 再测试！"
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 1800,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pnpm",
        paramsRedacted: { command: "pnpm build && pnpm vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t2",
        actionId: "a2",
        timestamp: 2000,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 10 passed (10)",
        rawTokenCount: 30
      }
    ]);

    const res1 = await registry.verifyEpisode(recoveredAfterCorrection, { cloudRouter: router });
    expect(ExternalOutcomeEventSchema.parse(res1.finalOutcome).outcome).toBe("verified_pass");
    expect(res1.finalOutcome.verifierId).toBe("cli_code_git");
    expect(res1.finalOutcome.evidence["recoveredAfterUserCorrection"]).toBe(true);
    // Machine verifier decided -> zero redundant rubric cloud calls
    expect(router.getMockProvider().invocations.length).toBe(0);

    // Case 2: User rejects AFTER machine pass (ts=3000 > ts=2000) -> verified_fail wins!
    const rejectedAfterPass = makeEpisode([
      ...recoveredAfterCorrection.events,
      {
        type: "UserIntentOrSteering",
        sessionId: "sess_1",
        turnId: "t3",
        timestamp: 3000,
        textRedacted: "Wrong! That broke the public API contract, undo it."
      }
    ]);
    const res2 = await registry.verifyEpisode(rejectedAfterPass, {});
    expect(res2.finalOutcome.outcome).toBe("verified_fail");
    expect(res2.finalOutcome.verifierId).toBe("user_steering_rubric");

    // Case 3: Multi-domain (CLI passes, Browser fails) -> machine verified_fail wins!
    const multiDomainConflict = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "c1",
        timestamp: 1000,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "c1",
        timestamp: 1100,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1200,
        actionCategory: "browser_gui",
        hostToolName: "playwright_click",
        canonicalAction: "browser.click",
        paramsRedacted: { selector: "#checkout" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_1",
        turnId: "t1",
        actionId: "b1",
        timestamp: 1300,
        status: "error",
        domOrStateHash: "dom_err",
        outputSnippetRedacted: "TimeoutError: waiting for selector #checkout",
        rawTokenCount: 25
      }
    ]);
    const res3 = await registry.verifyEpisode(multiDomainConflict, {});
    expect(res3.finalOutcome.outcome).toBe("verified_fail");
    expect(res3.finalOutcome.verifierId).toBe("browser_gui_dom");
    expect(res3.outcomes.length).toBe(2);

    // Case 4: Empty episode -> canonical inconclusive fallback
    const emptyRes = await registry.verifyEpisode(makeEpisode([]), {});
    expect(ExternalOutcomeEventSchema.parse(emptyRes.finalOutcome).outcome).toBe("inconclusive");
    expect(emptyRes.finalOutcome.confidence).toBe(0);
  });

  it("supports custom pluggable VerifierPlugin registration and unregistration", async () => {
    const registry = new VerifierRegistry();
    const customPlugin: VerifierPlugin = {
      id: "custom_sla_verifier",
      domains: ["general_workflow"],
      canVerify: () => true,
      async verify(ep) {
        return {
          eventId: "out_custom_1",
          type: "ExternalOutcome",
          sessionId: ep.sessionId,
          episodeId: ep.episodeId,
          timestamp: Date.now(),
          verifierId: "custom_sla_verifier",
          outcome: "verified_pass",
          confidence: 0.92,
          evidence: { slaMs: 12 }
        };
      }
    };

    registry.register(customPlugin);
    expect(registry.list().map((p) => p.id)).toEqual(["custom_sla_verifier"]);

    const res = await registry.verifyEpisode(makeEpisode([]));
    expect(res.finalOutcome.verifierId).toBe("custom_sla_verifier");
    expect(res.finalOutcome.outcome).toBe("verified_pass");

    expect(registry.unregister("custom_sla_verifier")).toBe(true);
    expect(registry.get("custom_sla_verifier")).toBeUndefined();

    // Faulty plugin throwing an error must not break other registered plugins
    const faultyPlugin: VerifierPlugin = {
      id: "faulty_plugin",
      domains: ["general_workflow"],
      canVerify: () => true,
      async verify() {
        throw new Error("boom");
      }
    };
    const resilientReg = createDefaultVerifierRegistry();
    resilientReg.register(faultyPlugin);
    const resResilient = await resilientReg.verifyEpisode(
      makeEpisode([
        {
          type: "UserIntentOrSteering",
          sessionId: "sess_1",
          turnId: "t1",
          timestamp: 1000,
          textRedacted: "Looks good, works now!"
        }
      ])
    );
    expect(resResilient.finalOutcome.outcome).toBe("verified_pass");
  });

  it("allows mid-episode scoped git checkout cleanup before later passing pytest and lets higher-confidence cli_code_git pass supersede earlier http.request fail", async () => {
    const cliVerifier = new CliCodeGitVerifier();
    const epCheckoutThenPass = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_clean_co",
        turnId: "t1",
        actionId: "w1",
        timestamp: 1000,
        actionCategory: "file_write",
        hostToolName: "Edit",
        canonicalAction: "file.edit",
        paramsRedacted: { file_path: "src/_pytest/capture.py" }
      },
      {
        type: "AgentAction",
        sessionId: "sess_clean_co",
        turnId: "t2",
        actionId: "g1",
        timestamp: 1100,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:git",
        paramsRedacted: { command: "git checkout -- testing/test_capture.py" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_clean_co",
        turnId: "t2",
        actionId: "g1",
        timestamp: 1200,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "",
        rawTokenCount: 1
      },
      {
        type: "AgentAction",
        sessionId: "sess_clean_co",
        turnId: "t3",
        actionId: "p1",
        timestamp: 1300,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pytest",
        paramsRedacted: { command: "pytest testing/test_capture.py" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_clean_co",
        turnId: "t3",
        actionId: "p1",
        timestamp: 1400,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "77 passed in 1.2s",
        rawTokenCount: 20
      }
    ]);
    const cleanRes = await cliVerifier.verify(epCheckoutThenPass, {});
    expect(cleanRes?.outcome).toBe("verified_pass");
    expect(cleanRes?.confidence).toBe(0.95);

    const reg = createDefaultVerifierRegistry();
    const httpThenPytestEp = makeEpisode([
      {
        type: "AgentAction",
        sessionId: "sess_http",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1000,
        actionCategory: "http_api",
        hostToolName: "Bash",
        canonicalAction: "http.request",
        paramsRedacted: { command: "curl https://github.com/pytest-dev/pytest/issues/5840" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_http",
        turnId: "t1",
        actionId: "h1",
        timestamp: 1100,
        status: "error",
        exitCode: 7,
        outputSnippetRedacted: "Failed to connect",
        rawTokenCount: 15
      },
      {
        type: "AgentAction",
        sessionId: "sess_http",
        turnId: "t2",
        actionId: "c1",
        timestamp: 1200,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:pytest",
        paramsRedacted: { command: "pytest testing/test_conftest.py" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "sess_http",
        turnId: "t2",
        actionId: "c1",
        timestamp: 1400,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "91 passed in 1.0s",
        rawTokenCount: 20
      }
    ]);
    const agg = await reg.verifyEpisode(httpThenPytestEp, {});
    expect(agg.finalOutcome.outcome).toBe("verified_pass");
    expect(agg.finalOutcome.verifierId).toBe("cli_code_git");
    expect(agg.finalOutcome.evidence["supersededExploratoryHttpFail"]).toBe(true);
  });
});
