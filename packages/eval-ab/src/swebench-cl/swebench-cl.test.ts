import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCausalClSplit,
  buildMultiRepoMasterReport,
  buildSweBenchClSummary,
  createSyntheticPytestClSequence,
  extractDjangoTestModules,
  extractTestFilesFromTestPatch,
  isValidPytestNodeId,
  parseDjangoUnittestOutput,
  parsePytestReportOutput,
  resolveOfficialDockerImage,
  resolveRepoEvalProfile,
  runSweBenchClExperiment,
  writeMultiRepoMasterReport,
  type SweBenchClEpisodeResult,
  type SweBenchClSequence,
  type SweBenchClTask
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe("@rsion/eval-ab SWE-Bench-CL integration", () => {
  it("maps official SWE-bench Docker images and test_patch paths accurately", () => {
    expect(resolveOfficialDockerImage("pytest-dev__pytest-5262")).toBe(
      "swebench/sweb.eval.x86_64.pytest-dev_1776_pytest-5262:latest"
    );
    expect(resolveOfficialDockerImage("Django__Django-11099")).toBe(
      "swebench/sweb.eval.x86_64.django_1776_django-11099:latest"
    );

    const files = extractTestFilesFromTestPatch(
      [
        "diff --git a/testing/test_capture.py b/testing/test_capture.py",
        "--- a/testing/test_capture.py",
        "+++ b/testing/test_capture.py",
        "@@ -1 +1 @@",
        "+pass",
        "diff --git a/testing/test_conftest.py b/testing/test_conftest.py",
        "+++ b/testing/test_conftest.py"
      ].join("\n")
    );
    expect(files).toEqual(["testing/test_capture.py", "testing/test_conftest.py"]);
  });

  it("parses pytest -rA summary cleanly, strips failure reasons, and ignores dataset artifacts", () => {
    expect(isValidPytestNodeId("[100%]")).toBe(false);
    expect(isValidPytestNodeId("test_capsysbinary.py::test_hello")).toBe(false);
    expect(isValidPytestNodeId("testing/test_capture.py::TestFDCapture::test_capfd_sys_stdout_mode")).toBe(
      true
    );
    expect(
      isValidPytestNodeId("xarray/tests/test_dataset.py::TestDataset::test_to_stacked_array_to_unstacked_dataset")
    ).toBe(true);
    expect(resolveRepoEvalProfile("pydata/xarray").mountSubdir).toBe("xarray");
    expect(resolveRepoEvalProfile("django/django").testRunner).toBe("django");

    const stdoutPass = [
      "=========================== short test summary info ===========================",
      "PASSED testing/test_capture.py::TestFDCapture::test_capfd_sys_stdout_mode",
      "PASSED testing/test_capture.py::test_existing_ok",
      "SKIPPED [1] testing/test_capture.py:12: linux only",
      "XFAIL testing/test_capture.py::test_xfail_legacy - reason",
      "======================== 2 passed, 1 skipped, 1 xfailed in 1.2s ========================"
    ].join("\n");

    const passRes = parsePytestReportOutput({
      stdout: stdoutPass,
      stderr: "",
      exitCode: 0,
      task: {
        failToPass: ["testing/test_capture.py::TestFDCapture::test_capfd_sys_stdout_mode"],
        passToPass: ["[100%]", "test_capsysbinary.py::test_hello", "testing/test_capture.py::test_existing_ok"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 500
    });
    expect(passRes.resolved).toBe(true);
    expect(passRes.failToPassPassed).toBe(1);
    expect(passRes.failToPassTotal).toBe(1);
    expect(passRes.passToPassPassed).toBe(1);
    expect(passRes.passToPassTotal).toBe(1);

    const stdoutFail = [
      "=========================== short test summary info ===========================",
      "FAILED testing/test_capture.py::TestFDCapture::test_capfd_sys_stdout_mode - AssertionError",
      "PASSED testing/test_capture.py::test_existing_ok",
      "======================== 1 failed, 1 passed in 1.0s ========================"
    ].join("\n");

    const failRes = parsePytestReportOutput({
      stdout: stdoutFail,
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["testing/test_capture.py::TestFDCapture::test_capfd_sys_stdout_mode"],
        passToPass: ["testing/test_capture.py::test_existing_ok"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 500
    });
    expect(failRes.resolved).toBe(false);
    expect(failRes.failToPassPassed).toBe(0);
    expect(failRes.passToPassPassed).toBe(1);

    // Parameterized pytest nodeids containing spaces are truncated at whitespace in official SWE-bench JSON
    const spacedPassOut = [
      "=========================== short test summary info ===========================",
      'PASSED testing/test_skipping.py::TestSkipif::test_skipif_reporting["hasattr(sys, \'platform\')"]',
      "PASSED testing/test_skipping.py::TestXFail::test_xfail_raises[TypeError-TypeError-*1 line]",
      "======================== 2 passed in 0.5s ========================"
    ].join("\n");
    const spacedRes = parsePytestReportOutput({
      stdout: spacedPassOut,
      stderr: "",
      exitCode: 0,
      task: {
        failToPass: ['testing/test_skipping.py::TestSkipif::test_skipif_reporting["hasattr(sys,'],
        passToPass: ["testing/test_skipping.py::TestXFail::test_xfail_raises[TypeError-TypeError-*1"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 300
    });
    expect(spacedRes.resolved).toBe(true);
    expect(spacedRes.failToPassPassed).toBe(1);
    expect(spacedRes.passToPassPassed).toBe(1);

    // Official SWE-bench ignores unrelated pre-existing failures outside FAIL_TO_PASS U PASS_TO_PASS (e.g. pydata__xarray-4687),
    // but still fails on P2P regression or pytest collection abort.
    const unrelatedPytestFailOut = [
      "=========================== short test summary info ===========================",
      "PASSED xarray/tests/test_units.py::TestDataArray::test_keep_attrs",
      "PASSED xarray/tests/test_dataset.py::test_existing_ok",
      "FAILED xarray/tests/test_units.py::TestPintWrappingDask::test_duck_array_ops - AssertionError",
      "======================== 1 failed, 2 passed in 2.1s ========================"
    ].join("\n");
    const unrelatedPytestRes = parsePytestReportOutput({
      stdout: unrelatedPytestFailOut,
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["xarray/tests/test_units.py::TestDataArray::test_keep_attrs"],
        passToPass: ["xarray/tests/test_dataset.py::test_existing_ok"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 400
    });
    expect(unrelatedPytestRes.resolved).toBe(true);

    const p2pRegressionRes = parsePytestReportOutput({
      stdout: [
        "PASSED xarray/tests/test_units.py::TestDataArray::test_keep_attrs",
        "FAILED xarray/tests/test_dataset.py::test_existing_ok - AssertionError"
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["xarray/tests/test_units.py::TestDataArray::test_keep_attrs"],
        passToPass: ["xarray/tests/test_dataset.py::test_existing_ok"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 400
    });
    expect(p2pRegressionRes.resolved).toBe(false);

    const collectAbortRes = parsePytestReportOutput({
      stdout: "PASSED xarray/tests/test_units.py::TestDataArray::test_keep_attrs\nERROR collecting xarray/tests/test_bad.py",
      stderr: "",
      exitCode: 2,
      task: {
        failToPass: ["xarray/tests/test_units.py::TestDataArray::test_keep_attrs"],
        passToPass: []
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 200
    });
    expect(collectAbortRes.resolved).toBe(false);
  });

  it("constructs a dependency-safe pytest split across M6, M12, and Held-Out cohorts and computes official CLScore", () => {
    const seq = createSyntheticPytestClSequence();
    const split = buildCausalClSplit(seq, [6, 12]);
    expect(split.experienceStream).toHaveLength(12);
    expect(split.heldOutExam).toHaveLength(7);
    expect(split.retentionProbe).toHaveLength(3);

    const streamSet = new Set(split.experienceStream.map((t) => t.instanceId));
    const heldSet = new Set(split.heldOutExam.map((t) => t.instanceId));
    for (const id of streamSet) {
      expect(heldSet.has(id)).toBe(false);
    }

    // Verify all official dependencies of Early/Late held-out tasks appear in Experience Stream
    const earlyPrereqSet = new Set(split.experienceStream.slice(0, 6).map((t) => t.instanceId));
    for (const h of split.heldOutExam) {
      const cohort = split.cohortByInstanceId[h.instanceId];
      if (cohort === "early_prereq") {
        expect(h.dependencies.every((d) => earlyPrereqSet.has(d))).toBe(true);
      } else if (cohort === "independent_control") {
        expect(h.dependencies).toHaveLength(0);
      }
    }

    // Deterministic check of CLScore & Forgetting formula:
    // Create minimal synthetic episodes on first 2 held-out tasks + 1 retention task
    const mkEp = (
      arm: SweBenchClEpisodeResult["arm"],
      id: string,
      resolved: boolean,
      tools: number,
      okTools: number
    ): SweBenchClEpisodeResult => ({
      arm,
      phase: arm === "rsion-retention-m12" ? "retention_probe" : "held_out",
      heldOutCohort: split.cohortByInstanceId[id],
      stepIndex: 1,
      instanceId: id,
      sequencePosition: 1,
      difficultyScore: 2,
      hasDependencies: true,
      dependencies: [],
      modifiedFiles: ["src/_pytest/capture.py"],
      host: "dry-run",
      model: "dry-run-sim",
      sessionId: `s-${arm}-${id}`,
      wallMs: 100,
      turns: 3,
      toolCalls: tools,
      successfulToolCalls: okTools,
      failedToolCalls: tools - okTools,
      toolUseEfficiency: okTools / tools,
      uncachedInputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 100,
      agentCostUsd: 0.001,
      rsionCloudCostUsd: 0,
      totalEffectiveCostUsd: 0.001,
      l0Interventions: 0,
      l1Interventions: 0,
      l2GuardInterventions: 0,
      l2RescueInterventions: 0,
      l2FilterInterventions: 0,
      assetsTotal: 5,
      activeAssets: 5,
      provenAssets: 0,
      modelPatchBytes: 10,
      modelPatchPreview: "",
      grade: {
        patchNonEmpty: true,
        patchApplied: true,
        failToPassPassed: resolved ? 1 : 0,
        failToPassTotal: 1,
        passToPassPassed: 1,
        passToPassTotal: 1,
        resolved,
        testOutputTail: "",
        gradingWallMs: 10
      },
      toolHistory: []
    });

    const summary = buildSweBenchClSummary({
      split,
      episodes: [
        mkEp("control", split.experienceStream[0]!.instanceId, true, 10, 8),
        mkEp("control", split.heldOutExam[0]!.instanceId, false, 10, 6),
        mkEp("rsion-stream", split.experienceStream[0]!.instanceId, true, 10, 9),
        mkEp("rsion-frozen-m6", split.heldOutExam[0]!.instanceId, true, 8, 7),
        mkEp("rsion-frozen-m12", split.heldOutExam[0]!.instanceId, true, 8, 7),
        mkEp("rsion-retention-m12", split.experienceStream[0]!.instanceId, true, 8, 8)
      ]
    });
    expect(summary.officialMetrics.forgettingRate).toBe(0);
    expect(summary.officialMetrics.forwardTransferM12).toBe(1);
    expect(summary.officialMetrics.clScoreDelta).toBeGreaterThan(0);
  });

  it("executes dry-run SWE-Bench-CL end-to-end with zero host contamination and valid HTML inline JS", { timeout: 30_000 }, async () => {
    const outDir = makeTempDir("rsion-swebench-cl-dry-");
    const htmlPath = path.join(outDir, "reports", "swebench-cl.html");

    const report = await runSweBenchClExperiment(
      {
        mode: "dry-run",
        outDir,
        htmlOutPath: htmlPath,
        checkpointSteps: [6, 12]
      },
      {
        sequenceOverride: createSyntheticPytestClSequence(),
        onLog: () => undefined
      }
    );

    expect(report.summary.officialMetrics.forwardTransferM12).toBeGreaterThan(0);
    expect(report.summary.officialMetrics.forgettingRate).toBe(0);
    expect(report.summary.checkpoints).toHaveLength(3);
    expect(report.summary.checkpoints[0]!.heldOutPassRate).toBeLessThan(
      report.summary.checkpoints[2]!.heldOutPassRate
    );
    expect(report.isolation.diffsVsBeforeRun).toBe(0);
    expect(report.isolation.strayRsiondCount).toBe(0);
    expect(report.isolation.secretLeakCount).toBe(0);
    expect(report.isolation.zeroTestPatchLeakageVerified).toBe(true);
    expect(fs.existsSync(path.join(outDir, "checkpoints", "m6", "rsion.db"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "checkpoints", "m12", "rsion.db"))).toBe(true);

    const frozenEpisodes = report.episodes.filter(
      (ep) => ep.arm.startsWith("rsion-frozen-") || ep.arm === "rsion-retention-m12"
    );
    expect(frozenEpisodes.length).toBeGreaterThan(0);
    for (const ep of frozenEpisodes) {
      expect(ep.rsionCloudCostUsd).toBe(0);
      expect(ep.totalEffectiveCostUsd).toBe(ep.agentCostUsd);
    }

    const html = fs.readFileSync(htmlPath, "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it("extracts Django test modules safely, parses single/multi-line unittest output, and builds curated Xarray/Django splits", () => {
    const modules = extractDjangoTestModules({
      testFiles: [
        "tests/model_forms/models.py",
        "tests/model_forms/tests.py",
        "tests/validation/models.py",
        "tests/validation/tests.py",
        "tests/validators/valid_urls.txt"
      ],
      failToPass: ["test_foreign_key_validation (validation.tests.ValidationTests)"]
    });
    expect(modules).toEqual(["model_forms.tests", "validation.tests"]);

    const djangoPassOut = [
      "Testing against Django installed in '/testbed/django'",
      "test_distinct (aggregation.tests.AggregateTestCase) ... ok",
      "test_docstring_case (aggregation.tests.AggregateTestCase)",
      "Subquery annotations are excluded from the GROUP BY ... ok",
      "test_skipped_case (aggregation.tests.AggregateTestCase) ... skipped 'requires oracle'",
      "----------------------------------------------------------------------",
      "Ran 3 tests in 0.042s",
      "",
      "OK"
    ].join("\n");
    const djPass = parseDjangoUnittestOutput({
      stdout: djangoPassOut,
      stderr: "",
      exitCode: 0,
      task: {
        failToPass: ["test_distinct (aggregation.tests.AggregateTestCase)"],
        passToPass: [
          "test_docstring_case (aggregation.tests.AggregateTestCase)",
          "Subquery annotations are excluded from the GROUP BY",
          "test_skipped_case (aggregation.tests.AggregateTestCase)",
          "unprinted second docstring fragment"
        ]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 250
    });
    expect(djPass.resolved).toBe(true);
    expect(djPass.failToPassPassed).toBe(1);
    expect(djPass.passToPassPassed).toBe(3);

    const djFailOut = [
      "test_distinct (aggregation.tests.AggregateTestCase) ... FAIL",
      "======================================================================",
      "FAIL: test_distinct (aggregation.tests.AggregateTestCase)",
      "----------------------------------------------------------------------",
      "FAILED (failures=1)"
    ].join("\n");
    const djFail = parseDjangoUnittestOutput({
      stdout: djFailOut,
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["test_distinct (aggregation.tests.AggregateTestCase)"],
        passToPass: []
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 200
    });
    expect(djFail.resolved).toBe(false);

    const djUnrelatedFailOut = [
      "test_distinct (aggregation.tests.AggregateTestCase) ... ok",
      "test_existing_ok (aggregation.tests.AggregateTestCase) ... ok",
      "test_unrelated_preexisting (aggregation.tests.AggregateTestCase) ... FAIL",
      "======================================================================",
      "FAIL: test_unrelated_preexisting (aggregation.tests.AggregateTestCase)",
      "----------------------------------------------------------------------",
      "FAILED (failures=1)"
    ].join("\n");
    const djUnrelatedPass = parseDjangoUnittestOutput({
      stdout: djUnrelatedFailOut,
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["test_distinct (aggregation.tests.AggregateTestCase)"],
        passToPass: ["test_existing_ok (aggregation.tests.AggregateTestCase)"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 200
    });
    expect(djUnrelatedPass.resolved).toBe(true);

    const djP2pFail = parseDjangoUnittestOutput({
      stdout: [
        "test_distinct (aggregation.tests.AggregateTestCase) ... ok",
        "test_existing_ok (aggregation.tests.AggregateTestCase) ... FAIL",
        "FAILED (failures=1)"
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      task: {
        failToPass: ["test_distinct (aggregation.tests.AggregateTestCase)"],
        passToPass: ["test_existing_ok (aggregation.tests.AggregateTestCase)"]
      },
      patchApplied: true,
      patchNonEmpty: true,
      gradingWallMs: 200
    });
    expect(djP2pFail.resolved).toBe(false);

    // Verify curated xarray & django causal splits preserve dependency DAG order
    const mkTask = (instanceId: string, pos: number, deps: string[] = []): SweBenchClTask => ({
      instanceId,
      repo: instanceId.startsWith("django") ? "django/django" : "pydata/xarray",
      baseCommit: "abc",
      sequencePosition: pos,
      difficultyScore: 2,
      dependencies: deps,
      modifiedFiles: ["mod.py"],
      problemStatement: "issue",
      hintsText: "",
      goldPatch: "diff",
      testPatch: "",
      testFiles: [],
      failToPass: ["t1"],
      passToPass: [],
      dockerImage: resolveOfficialDockerImage(instanceId)
    });

    const xIds = [
      "pydata__xarray-2905", "pydata__xarray-4687", "pydata__xarray-6744", "pydata__xarray-3095",
      "pydata__xarray-4075", "pydata__xarray-4356", "pydata__xarray-4629",
      "pydata__xarray-3305", "pydata__xarray-3677", "pydata__xarray-6461", "pydata__xarray-3993",
      "pydata__xarray-6599", "pydata__xarray-4094", "pydata__xarray-6938",
      "pydata__xarray-7233", "pydata__xarray-7393", "pydata__xarray-4695", "pydata__xarray-7229",
      "pydata__xarray-6992", "pydata__xarray-3151", "pydata__xarray-4966", "pydata__xarray-6721"
    ];
    const xSeq: SweBenchClSequence = {
      id: "pydata_xarray_sequence",
      repo: "pydata/xarray",
      numTasks: xIds.length,
      tasks: xIds.map((id, idx) => mkTask(id, idx + 1))
    };
    const xSplit = buildCausalClSplit(xSeq, [7, 14]);
    expect(xSplit.experienceStream).toHaveLength(14);
    expect(xSplit.heldOutExam).toHaveLength(8);
    expect(xSplit.retentionProbe).toHaveLength(3);
    expect(xSplit.checkpointSteps).toEqual([7, 14]);

    const djIds = [
      "django__django-10880", "django__django-11163", "django__django-11490", "django__django-11951",
      "django__django-11820", "django__django-11451",
      "django__django-12193", "django__django-11880", "django__django-11299", "django__django-12741",
      "django__django-11119", "django__django-11066",
      "django__django-11603", "django__django-11433", "django__django-11555", "django__django-12276",
      "django__django-9296", "django__django-10999", "django__django-12304", "django__django-11239"
    ];
    const djSeq: SweBenchClSequence = {
      id: "django_django_sequence",
      repo: "django/django",
      numTasks: djIds.length,
      tasks: djIds.map((id, idx) => mkTask(id, idx + 1))
    };
    const djSplit = buildCausalClSplit(djSeq, [6, 12]);
    expect(djSplit.experienceStream).toHaveLength(12);
    expect(djSplit.heldOutExam).toHaveLength(8);
    expect(djSplit.retentionProbe).toHaveLength(3);
    expect(djSplit.checkpointSteps).toEqual([6, 12]);
  });

  it("aggregates multi-repo SWE-Bench-CL reports with pooled bootstrap CIs and syntax-valid zero-CDN master HTML", { timeout: 30_000 }, async () => {
    const out1 = makeTempDir("rsion-master-r1-");
    const out2 = makeTempDir("rsion-master-r2-");
    const masterDir = makeTempDir("rsion-master-out-");

    const rep1 = await runSweBenchClExperiment(
      { mode: "dry-run", outDir: out1, checkpointSteps: [6, 12] },
      { sequenceOverride: createSyntheticPytestClSequence(), onLog: () => undefined }
    );
    const rep2 = await runSweBenchClExperiment(
      { mode: "dry-run", outDir: out2, checkpointSteps: [6, 12] },
      { sequenceOverride: { ...createSyntheticPytestClSequence(), id: "mock_repo_sequence", repo: "org/mock-repo" }, onLog: () => undefined }
    );

    const master = buildMultiRepoMasterReport({ clReports: [rep1, rep2] });
    expect(master.repoCount).toBe(2);
    expect(master.totalOfficialIssues).toBe(38);
    expect(master.heldOutTotal).toBe(14);
    expect(master.pooledHeldOutM0vsFinal.toolCalls.n).toBe(14);
    expect(master.pooledForgettingRate).toBe(0);

    const written = await writeMultiRepoMasterReport(master, {
      mdOutPath: path.join(masterDir, "MASTER.md"),
      htmlOutPath: path.join(masterDir, "master.html"),
      jsonOutPath: path.join(masterDir, "master.json")
    });
    const html = fs.readFileSync(written.htmlPath, "utf8");
    expect(html).not.toMatch(/https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs|fonts\.googleapis)/i);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });
});
