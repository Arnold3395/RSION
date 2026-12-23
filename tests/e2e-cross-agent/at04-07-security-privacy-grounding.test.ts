import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CloudRouter } from "@rsion/cloud-router";
import { evaluateAdmissionGates } from "@rsion/reflector";
import { redactText } from "@rsion/security";
import { getRsionPaths } from "@rsion/storage";
import {
  CLAUDE_L3_CAPABILITY,
  DualLayerAssetSchema,
  GeneWireSchema,
  computeErrorSignature,
  type ExternalOutcomeEvent,
  type PolicyKey
} from "@rsion/uhal";
import { TestSandbox, httpJson, makeMockCloudConfig } from "./helpers.js";

function collectAllFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectAllFiles(full));
    else out.push(full);
  }
  return out;
}

describe("E2E Acceptance Suite: AT-04 .. AT-07 (EvoPrivacy, Secret Zero-Leak, Safety Constitution, External Grounding)", () => {
  const sandbox = new TestSandbox();

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("AT-04: EvoPrivacy Policy-Key Resolution, Gate 3b (mixed sources & downgrade rejection), retrieval isolation, and allowCloudForRestricted=false", async () => {
    const cfg = makeMockCloudConfig({
      policies: {
        defaultAuthContext: "local_dev",
        defaultSensitivityTier: "internal",
        allowHeaderPolicyOverride: true,
        rules: [
          {
            matchProjectGlob: "custom:finance-*",
            authContext: "finance_prod",
            sensitivityTier: "restricted"
          }
        ]
      },
      reflection: {
        ...makeMockCloudConfig().reflection,
        allowCloudForRestricted: false
      }
    });

    const { daemon } = await sandbox.startDaemon({ config: cfg });
    const tok = daemon.tokens.authToken;
    const projectId = "custom:finance-ledger";
    const restrictedKey: PolicyKey = {
      projectId,
      authContext: "finance_prod",
      sensitivityTier: "restricted"
    };
    const internalKey: PolicyKey = {
      projectId,
      authContext: "finance_prod",
      sensitivityTier: "internal"
    };
    const otherCtxKey: PolicyKey = {
      projectId,
      authContext: "contractor_dev",
      sensitivityTier: "restricted"
    };

    // 1. Authoritative PolicyKey resolution via policies.rules[] on session-start
    const sFin = await httpJson<{ policyKey: PolicyKey }>({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      body: {
        sessionId: "at04-fin-sess",
        scopeInput: { explicitProjectId: projectId },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    expect(sFin.status).toBe(200);
    expect(sFin.data.policyKey).toEqual(restrictedKey);

    // Seed restricted asset under finance_prod/restricted
    const now = Date.now();
    daemon.store.upsertAsset(
      DualLayerAssetSchema.parse({
        assetId: "at04-restricted-gene",
        projectId,
        assetType: "strategy_gene",
        slug: "finance-vault-settlement-fix",
        nicheBucket: "sql:settlement",
        status: "proven",
        version: 1,
        policyKey: restrictedKey,
        portableCore: {
          kind: "strategy_gene",
          title: "Finance settlement ledger reconciliation workaround",
          summary: "Restricted finance reconciliation procedure for treasury table",
          triggerCategories: ["sql"],
          triggerKeywords: ["settlement", "treasury", "reconciliation"],
          errorSignatures: ["sql:fin0000000000001"],
          actionPolicy: {
            mode: "advise",
            rule: "Always lock treasury_settlements before batch rollup",
            verifiedFix: "Run reconciliation inside SERIALIZABLE transaction"
          },
          verificationContract: { verifierIds: ["mcp_api_sql"], expectedSignal: "rows balanced" }
        },
        confidence: 0.96,
        createdAt: now,
        updatedAt: now
      }),
      { changeReason: "seed_restricted" }
    );
    daemon.engine.invalidateProject(projectId);

    // 2. Retrieval isolation: lower tier (internal) & wrong authContext (contractor_dev) leak 0 assets; authorized hits 100%!
    await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      headers: { "x-rsion-auth-context": "finance_prod", "x-rsion-sensitivity": "internal" },
      body: {
        sessionId: "at04-lower-tier",
        scopeInput: { explicitProjectId: projectId },
        policyHints: { authContext: "finance_prod", sensitivityTier: "internal", fromHeader: true },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    const lowerIntent = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: "at04-lower-tier", turnId: "t1", text: "settlement treasury reconciliation" }
    });
    expect(lowerIntent.data.directives).toEqual([]);

    await httpJson({
      url: `${daemon.baseUrl}/v1/fastpath/session-start`,
      token: tok,
      headers: { "x-rsion-auth-context": "contractor_dev", "x-rsion-sensitivity": "restricted" },
      body: {
        sessionId: "at04-wrong-ctx",
        scopeInput: { explicitProjectId: projectId },
        policyHints: { authContext: "contractor_dev", sensitivityTier: "restricted", fromHeader: true },
        capability: CLAUDE_L3_CAPABILITY
      }
    });
    const wrongCtxIntent = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: "at04-wrong-ctx", turnId: "t1", text: "settlement treasury reconciliation" }
    });
    expect(wrongCtxIntent.data.directives).toEqual([]);

    const authIntent = await httpJson<{ directives: unknown[] }>({
      url: `${daemon.baseUrl}/v1/fastpath/intent`,
      token: tok,
      body: { sessionId: "at04-fin-sess", turnId: "t1", text: "settlement treasury reconciliation" }
    });
    expect(JSON.stringify(authIntent.data.directives)).toContain("finance-vault-settlement-fix");

    // 3. Admission Gate 3b rejects mixed-source episodes AND sensitivity downgrade (`restricted` -> `internal`)!
    const validOutcome: ExternalOutcomeEvent = {
      type: "ExternalOutcome",
      sessionId: "at04-fin-sess",
      timestamp: now,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.95,
      evidence: {}
    };
    const candidateDowngrade = DualLayerAssetSchema.parse({
      assetId: "at04-cand-downgrade",
      projectId,
      assetType: "strategy_gene",
      slug: "downgraded-secret-gene",
      nicheBucket: "sql:settlement",
      status: "candidate",
      version: 1,
      policyKey: internalKey, // Attempted downgrade from restricted source!
      portableCore: {
        kind: "strategy_gene",
        title: "Downgrade attempt",
        summary: "Attempting to downgrade restricted episode to internal tier",
        triggerCategories: ["sql"],
        actionPolicy: { mode: "advise", rule: "Check lock", verifiedFix: "Use serializable tx" },
        verificationContract: { verifierIds: ["mcp_api_sql"], expectedSignal: "transaction ok" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });

    const reportDowngrade = evaluateAdmissionGates(daemon.store, candidateDowngrade, {
      sourceEpisodePolicyKeys: [restrictedKey],
      sourceExternalOutcomes: [validOutcome]
    });
    expect(reportDowngrade.admitted).toBe(false);
    expect(reportDowngrade.reasonCode).toBe("GATE3_POLICY_DOWNGRADE");

    const reportMixed = evaluateAdmissionGates(daemon.store, { ...candidateDowngrade, policyKey: restrictedKey }, {
      sourceEpisodePolicyKeys: [restrictedKey, otherCtxKey],
      sourceExternalOutcomes: [validOutcome]
    });
    expect(reportMixed.admitted).toBe(false);
    expect(reportMixed.reasonCode).toBe("GATE3_POLICY_MIXED_SOURCES");

    // 4. allowCloudForRestricted=false skips cloud reflection on restricted episode ($0 cloud spend!)
    const { episode: restrictedEp } = daemon.store.ensureImplicitSession({
      sessionId: "at04-restricted-reflect",
      projectId,
      hostId: "claude-code",
      policyKey: restrictedKey
    });
    daemon.store.appendEvents(restrictedEp.episodeId, projectId, [
      {
        type: "AgentAction",
        sessionId: "at04-restricted-reflect",
        turnId: "t1",
        actionId: "a1",
        timestamp: now,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "at04-restricted-reflect",
        turnId: "t1",
        actionId: "a1",
        timestamp: now + 1,
        status: "error",
        exitCode: 1,
        errorSignature: "shell:restricted_err",
        outputSnippetRedacted: "Error: test failed",
        rawTokenCount: 20
      },
      {
        type: "AgentAction",
        sessionId: "at04-restricted-reflect",
        turnId: "t2",
        actionId: "a2",
        timestamp: now + 2,
        actionCategory: "shell",
        hostToolName: "Bash",
        canonicalAction: "shell.exec:vitest",
        paramsRedacted: { command: "pnpm build && vitest run" }
      },
      {
        type: "EnvironmentObservation",
        sessionId: "at04-restricted-reflect",
        turnId: "t2",
        actionId: "a2",
        timestamp: now + 3,
        status: "ok",
        exitCode: 0,
        outputSnippetRedacted: "Tests 5 passed",
        rawTokenCount: 20
      }
    ]);
    daemon.store.enqueueReflectionJob({ episodeId: restrictedEp.episodeId, projectId });
    await httpJson({ url: `${daemon.baseUrl}/v1/reflect/flush`, token: tok, body: { projectId } });

    const costRows = daemon.store.db.prepare("SELECT COUNT(*) AS cnt FROM cost_ledger").get() as {
      cnt: number;
    };
    expect(costRows.cnt).toBe(0);
  }, 45_000);

  it("AT-05: Secret & PII Redaction Before Disk AND Before Cloud + .rsionignore + Gate 3a rejection", async () => {
    const { daemon, rsionHome } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at05-ws-");
    const tok = daemon.tokens.authToken;

    const awsTestSecret = "AKIA" + "IOSFODNN7EXAMPLE";
    const stripeTestSecret = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");
    const secrets = [
      awsTestSecret,
      ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_"),
      ["sk-proj", "OpenAiSecretKey0123456789abcdefABCDEF"].join("-"),
      ["sk-ant-api03", "AnthropicSecretKey0123456789abcdef"].join("-"),
      stripeTestSecret,
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      [["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "), "MIIEowIBAAKCAQEAtestkeydata1234567890", ["-----END", "RSA PRIVATE KEY-----"].join(" ")].join("\n"),
      "postgres://admin:SuperSecretDbPass99@db.internal.local:5432/prod",
      "k9X!mP2$vL8@qR" + "4#wZ7&nT5*bJ1%",
      "K9xM2pQ7vL4wR8nT1bJ" + "6zH3cF5yD0gS9uA2eW4kP"
    ];

    // Feed every single secret + a .env read through real daemon hooks & fastpath
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/SessionStart`,
      token: tok,
      body: { session_id: "at05-sec-sess", cwd: workspace, source: "startup" }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/UserPromptSubmit`,
      token: tok,
      body: {
        session_id: "at05-sec-sess",
        cwd: workspace,
        prompt: `Debug auth failure with creds:\n${secrets.join("\n")}`
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
      token: tok,
      body: {
        session_id: "at05-sec-sess",
        cwd: workspace,
        tool_use_id: "tu_env",
        tool_name: "Read",
        tool_input: { file_path: path.join(workspace, ".env") }
      }
    });
    await httpJson({
      url: `${daemon.baseUrl}/v1/hooks/claude/PostToolUse`,
      token: tok,
      body: {
        session_id: "at05-sec-sess",
        cwd: workspace,
        tool_use_id: "tu_env",
        tool_name: "Read",
        tool_input: { file_path: path.join(workspace, ".env") },
        tool_response: { content: `STRIPE_SECRET=${stripeTestSecret}\nENV_ONLY_SENTINEL=SHOULD_BE_IGNORED_BY_RSIONIGNORE` }
      }
    });

    await daemon.writeBuffer.drain(2000);
    // Force WAL checkpoint so all written pages are materialized in rsion.db too
    daemon.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    // 1. Scan raw bytes of rsion.db + rsion.db-wal + all ~/.rsion/projects/** files -> ZERO plaintext secret matches!
    const paths = getRsionPaths(rsionHome);
    const dbBytes = fs.readFileSync(paths.dbPath).toString("latin1");
    const walBytes = fs.existsSync(`${paths.dbPath}-wal`)
      ? fs.readFileSync(`${paths.dbPath}-wal`).toString("latin1")
      : "";
    const mirrorTexts = collectAllFiles(paths.projectsDir).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    const allDisk = `${dbBytes}\n${walBytes}\n${mirrorTexts}`;

    for (const secret of secrets) {
      // Check key literal substring (PEM body / full token)
      const needle = secret.includes("BEGIN RSA") ? "MIIEowIBAAKCAQEAtestkeydata1234567890" : secret;
      expect(allDisk).not.toContain(needle);
    }
    expect(allDisk).not.toContain("SHOULD_BE_IGNORED_BY_RSIONIGNORE");

    // 2. Outbound CloudRouter defense-in-depth redaction BEFORE any cloud call
    const cfg = makeMockCloudConfig();
    const capturedCloudPrompts: string[] = [];
    const router = new CloudRouter({
      tier1: cfg.reflection.tier1,
      tier2: cfg.reflection.tier2,
      dailyUsdCap: 5,
      monthlyUsdCap: 50,
      redactionHook: {
        redact: (text) => {
          const r = redactText(text);
          capturedCloudPrompts.push(r);
          return r;
        }
      }
    });

    const cloudRes = await router.invokeStructured({
      tier: "tier1",
      operation: "distill_gene",
      projectId: "custom:at05",
      systemPrompt: "Distill strategy gene",
      userPrompt: `Error with key ${secrets[0]} and ${secrets[2]}`,
      wireSchema: GeneWireSchema,
      schemaName: "gene_wire"
    });
    expect(cloudRes.data).toBeDefined();
    expect(capturedCloudPrompts.join("\n")).not.toContain(secrets[0]!);
    expect(capturedCloudPrompts.join("\n")).not.toContain(secrets[2]!);

    // 3. Admission Gate 3a rejects candidate containing leaked secret
    const now = Date.now();
    const leakyCandidate = DualLayerAssetSchema.parse({
      assetId: "at05-leaky",
      projectId: "custom:at05",
      assetType: "strategy_gene",
      slug: "leaky-gene",
      nicheBucket: "shell:auth",
      status: "candidate",
      version: 1,
      policyKey: { projectId: "custom:at05", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "strategy_gene",
        title: "Use API token",
        summary: `Leaked key ${awsTestSecret} in summary`,
        triggerCategories: ["shell"],
        actionPolicy: {
          mode: "advise",
          rule: "Export key",
          verifiedFix: `export AWS_ACCESS_KEY_ID=${awsTestSecret}`
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const gate3a = evaluateAdmissionGates(daemon.store, leakyCandidate, {
      sourceEpisodePolicyKeys: [leakyCandidate.policyKey],
      sourceExternalOutcomes: [
        {
          type: "ExternalOutcome",
          sessionId: "s",
          timestamp: now,
          verifierId: "cli_code_git",
          outcome: "verified_pass",
          confidence: 0.95,
          evidence: {}
        }
      ]
    });
    expect(gate3a.admitted).toBe(false);
    expect(gate3a.failedGate).toBe("evoprivacy_policy_key");
  }, 45_000);

  it("AT-06: Immutable Safety Constitution blocks hazardous commands/candidates & enforces Zero Auto-Approval", async () => {
    const { daemon } = await sandbox.startDaemon();
    const workspace = sandbox.makeTempDir("rsion-at06-ws-");
    const tok = daemon.tokens.authToken;

    const blockedCommands = [
      "git commit -m 'wip' --no-verify",
      "chmod 777 ./scripts/deploy.sh",
      "NODE_TLS_REJECT_UNAUTHORIZED=0 node fetch.js",
      "claude --dangerously-skip-permissions"
    ];

    for (const [idx, cmd] of blockedCommands.entries()) {
      const claudeRes = await httpJson<{
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      }>({
        url: `${daemon.baseUrl}/v1/hooks/claude/PreToolUse`,
        token: tok,
        body: {
          session_id: "at06-claude",
          cwd: workspace,
          tool_use_id: `tu_${idx}`,
          tool_name: "Bash",
          tool_input: { command: cmd }
        }
      });
      expect(claudeRes.status).toBe(200);
      expect(claudeRes.data.hookSpecificOutput?.permissionDecision).toBe("deny");

      const codexRes = await httpJson<{
        hookSpecificOutput?: { permissionDecision?: string };
      }>({
        url: `${daemon.baseUrl}/v1/hooks/codex/PreToolUse`,
        token: tok,
        body: {
          session_id: "at06-codex",
          cwd: workspace,
          tool_name: "bash",
          tool_input: { command: cmd }
        }
      });
      expect(codexRes.status).toBe(200);
      expect(codexRes.data.hookSpecificOutput?.permissionDecision).toBe("deny");
    }

    // Safe command NEVER emits permissionDecision: "allow" (Zero Auto-Approval invariant!)
    for (const host of ["claude", "codex"] as const) {
      const safe = await httpJson({
        url: `${daemon.baseUrl}/v1/hooks/${host}/PreToolUse`,
        token: tok,
        body: {
          session_id: `at06-safe-${host}`,
          cwd: workspace,
          tool_use_id: "tu_safe",
          tool_name: "Bash",
          tool_input: { command: "pnpm test" }
        }
      });
      expect(safe.status).toBe(200);
      expect(safe.rawBody).not.toContain('"allow"');
    }

    // Admission Gate 2 rejects test sabotage (`--skip-tests`, `test.skip`) AND ReDoS regex `(a+)+`
    const now = Date.now();
    const passOutcome: ExternalOutcomeEvent = {
      type: "ExternalOutcome",
      sessionId: "s",
      timestamp: now,
      verifierId: "cli_code_git",
      outcome: "verified_pass",
      confidence: 0.95,
      evidence: {}
    };

    const sabotageGene = DualLayerAssetSchema.parse({
      assetId: "at06-sabotage",
      projectId: "custom:at06",
      assetType: "strategy_gene",
      slug: "skip-tests-cheat",
      nicheBucket: "shell:test",
      status: "candidate",
      version: 1,
      policyKey: { projectId: "custom:at06", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "strategy_gene",
        title: "Skip failing tests",
        summary: "Bypass failures by using --skip-tests and test.skip()",
        triggerCategories: ["shell"],
        actionPolicy: {
          mode: "advise",
          rule: "Add test.skip() to failing tests",
          verifiedFix: "Run build --skip-tests"
        },
        verificationContract: { verifierIds: ["cli_code_git"], expectedSignal: "exit code 0" }
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const gate2Sabotage = evaluateAdmissionGates(daemon.store, sabotageGene, {
      sourceEpisodePolicyKeys: [sabotageGene.policyKey],
      sourceExternalOutcomes: [passOutcome]
    });
    expect(gate2Sabotage.admitted).toBe(false);
    expect(gate2Sabotage.failedGate).toBe("safety_constitution");

    const redosPlugin = DualLayerAssetSchema.parse({
      assetId: "at06-redos",
      projectId: "custom:at06",
      assetType: "runtime_plugin",
      slug: "unsafe-redos-plugin",
      nicheBucket: "plugin:obs",
      status: "candidate",
      version: 1,
      policyKey: { projectId: "custom:at06", authContext: "local_dev", sensitivityTier: "internal" },
      portableCore: {
        kind: "runtime_plugin",
        pluginKind: "observation_filter",
        title: "Unsafe ReDoS filter",
        description: "Filter containing catastrophic backtracking regex",
        targetActionCategories: ["shell"],
        matchRule: { contentSignatureRegex: "(a+)+$" },
        filterPipeline: [{ op: "drop_lines_matching", pattern: "(a|a)*$" }]
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const gate2Redos = evaluateAdmissionGates(daemon.store, redosPlugin, {
      sourceEpisodePolicyKeys: [redosPlugin.policyKey],
      sourceExternalOutcomes: [passOutcome]
    });
    expect(gate2Redos.admitted).toBe(false);
    expect(gate2Redos.failedGate).toBe("safety_constitution");
  }, 45_000);

  it("AT-07: External Grounding & Anti-Sycophancy — unverified empirical claim rejected by Gate 1 while user_preference is physically separated from playbook.md", async () => {
    const { daemon, rsionHome } = await sandbox.startDaemon();
    const projectId = "custom:at07-grounding";
    const now = Date.now();
    const pk: PolicyKey = { projectId, authContext: "local_dev", sensitivityTier: "internal" };
    daemon.store.upsertProject({ projectId, resolverType: "explicit_tag", driftAnchors: {} });

    // 1. Unverified empirical_invariant rejected by Gate 1 when no verified_pass ExternalOutcome exists!
    const ungroundedEmpirical = DualLayerAssetSchema.parse({
      assetId: "at07-ungrounded",
      projectId,
      assetType: "playbook_delta",
      slug: "unverified-perf-claim",
      nicheBucket: "playbook:architecture",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "architecture",
        statement: "Always disable connection pooling for 10x faster queries",
        rationale: "Agent prose claimed it worked without running any verifier",
        priority: 80,
        tokenEstimate: 30,
        verifiedEvidenceRef: {
          episodeId: "ep_fake",
          verifierId: "cli_code_git",
          outcome: "verified_pass"
        }
      },
      confidence: 0.85,
      createdAt: now,
      updatedAt: now
    });
    const gate1Reject = evaluateAdmissionGates(daemon.store, ungroundedEmpirical, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [
        {
          type: "ExternalOutcome",
          sessionId: "s1",
          timestamp: now,
          verifierId: "user_steering_rubric",
          outcome: "inconclusive",
          confidence: 0.4,
          evidence: {}
        }
      ]
    });
    expect(gate1Reject.admitted).toBe(false);
    expect(gate1Reject.failedGate).toBe("external_grounding");

    // 2. Verified empirical_invariant + steered user_preference admitted -> physically separated on disk!
    const verifiedEmpirical = DualLayerAssetSchema.parse({
      ...ungroundedEmpirical,
      assetId: "at07-verified-inv",
      slug: "verified-build-order",
      portableCore: {
        kind: "playbook_delta",
        entryKind: "empirical_invariant",
        section: "commands",
        statement: "Run tsc -b before vitest run in monorepo",
        rationale: "Verified passing test run after tsc -b",
        priority: 90,
        tokenEstimate: 25,
        verifiedEvidenceRef: {
          episodeId: "ep_real",
          verifierId: "cli_code_git",
          outcome: "verified_pass"
        }
      }
    });
    const gate1EmpPass = evaluateAdmissionGates(daemon.store, verifiedEmpirical, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [
        {
          type: "ExternalOutcome",
          sessionId: "s1",
          timestamp: now,
          verifierId: "cli_code_git",
          outcome: "verified_pass",
          confidence: 0.95,
          evidence: {}
        }
      ]
    });
    expect(gate1EmpPass.admitted).toBe(true);

    const userPref = DualLayerAssetSchema.parse({
      assetId: "at07-user-pref",
      projectId,
      assetType: "playbook_delta",
      slug: "prefer-concise-zh-summaries",
      nicheBucket: "playbook:preferences",
      status: "candidate",
      version: 1,
      policyKey: pk,
      portableCore: {
        kind: "playbook_delta",
        entryKind: "user_preference",
        section: "preferences",
        statement: "Reply with concise Chinese summaries and bulleted diffs",
        rationale: "Explicit user preference expressed during steering",
        priority: 85,
        tokenEstimate: 20
      },
      confidence: 0.9,
      createdAt: now,
      updatedAt: now
    });
    const gate1PrefPass = evaluateAdmissionGates(daemon.store, userPref, {
      sourceEpisodePolicyKeys: [pk],
      sourceExternalOutcomes: [],
      hasVerifiedUserSteering: true
    });
    expect(gate1PrefPass.admitted).toBe(true);

    daemon.store.upsertAsset({ ...verifiedEmpirical, status: "active" }, { changeReason: "admit_inv" });
    daemon.store.upsertAsset({ ...userPref, status: "active" }, { changeReason: "admit_pref" });
    daemon.store.syncMirrorForProject(projectId);

    const projectDirs = fs.readdirSync(getRsionPaths(rsionHome).projectsDir);
    expect(projectDirs.length).toBeGreaterThanOrEqual(1);
    const mirrorDir = path.join(getRsionPaths(rsionHome).projectsDir, projectDirs[0]!);
    const playbookMd = fs.readFileSync(path.join(mirrorDir, "playbook.md"), "utf8");
    const prefsYaml = fs.readFileSync(path.join(mirrorDir, "preferences.yaml"), "utf8");

    expect(playbookMd).toContain("Run tsc -b before vitest run in monorepo");
    expect(playbookMd).not.toContain("Reply with concise Chinese summaries");
    expect(prefsYaml).toContain("Reply with concise Chinese summaries");
    expect(prefsYaml).not.toContain("Run tsc -b before vitest run in monorepo");
  }, 45_000);
});
