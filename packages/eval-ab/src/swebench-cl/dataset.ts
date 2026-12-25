import fs from "node:fs";
import path from "node:path";
import type {
  HeldOutCohort,
  SweBenchClDataset,
  SweBenchClDatasetKind,
  SweBenchClPhase,
  SweBenchClSequence,
  SweBenchClSplit,
  SweBenchClTask
} from "./types.js";

export const OFFICIAL_SWEBENCH_CL_CURRICULUM_URL =
  "https://raw.githubusercontent.com/thomasjoshi/agents-never-forget/main/data/SWE-Bench-CL-Curriculum.json";
export const OFFICIAL_SWEBENCH_CL_STREAM_URL =
  "https://raw.githubusercontent.com/thomasjoshi/agents-never-forget/main/data/SWE-Bench-CL-Task-Stream.json";

const PYTEST_CURATED_STREAM_IDS: readonly string[] = [
  // Phase 1 (T1..T6 -> Frozen M6 covers capture, skipping, pathlib, pastebin, setuponly, compat)
  "pytest-dev__pytest-5262",
  "pytest-dev__pytest-7432",
  "pytest-dev__pytest-5840",
  "pytest-dev__pytest-5809",
  "pytest-dev__pytest-7205",
  "pytest-dev__pytest-5631",
  // Phase 2 (T7..T12 -> Frozen M12 adds logging, unittest, python, mark/expression, reports)
  "pytest-dev__pytest-7571",
  "pytest-dev__pytest-7236",
  "pytest-dev__pytest-6197",
  "pytest-dev__pytest-6202",
  "pytest-dev__pytest-7324",
  "pytest-dev__pytest-5787"
];

const PYTEST_CURATED_HELD_OUT_COHORTS: Readonly<Record<string, HeldOutCohort>> = {
  // Early-prerequisite dependent (prerequisites solved in T1..T6)
  "pytest-dev__pytest-7521": "early_prereq",
  "pytest-dev__pytest-7982": "early_prereq",
  "pytest-dev__pytest-7490": "early_prereq",
  // Late-prerequisite dependent (prerequisites solved in T7..T12)
  "pytest-dev__pytest-10051": "late_prereq",
  "pytest-dev__pytest-8399": "late_prereq",
  "pytest-dev__pytest-10081": "late_prereq",
  // Hard independent control (mark/structures.py, sibling of T11 mark/expression.py)
  "pytest-dev__pytest-10356": "independent_control"
};

const PYTEST_CURATED_RETENTION_IDS: readonly string[] = [
  "pytest-dev__pytest-5262",
  "pytest-dev__pytest-7432",
  "pytest-dev__pytest-5840"
];

const XARRAY_CURATED_STREAM_IDS: readonly string[] = [
  // Phase 1 (T1..T7 -> Frozen M7 covers core variable, computation, rolling, indexing, weighted, nanops, merge)
  "pydata__xarray-2905",
  "pydata__xarray-4687",
  "pydata__xarray-6744",
  "pydata__xarray-3095",
  "pydata__xarray-4075",
  "pydata__xarray-4356",
  "pydata__xarray-4629",
  // Phase 2 (T8..T14 -> Frozen M14 covers dataset, computation chains, dataarray, combined variable/dataset chains)
  "pydata__xarray-3305",
  "pydata__xarray-3677",
  "pydata__xarray-6461",
  "pydata__xarray-3993",
  "pydata__xarray-6599",
  "pydata__xarray-4094",
  "pydata__xarray-6938"
];

const XARRAY_CURATED_HELD_OUT_COHORTS: Readonly<Record<string, HeldOutCohort>> = {
  // Early-prerequisite dependent (prerequisites solved in T1..T7)
  "pydata__xarray-7233": "early_prereq",
  "pydata__xarray-7393": "early_prereq",
  // Late-prerequisite dependent (prerequisites solved in T8..T14)
  "pydata__xarray-4695": "late_prereq",
  "pydata__xarray-7229": "late_prereq",
  "pydata__xarray-6992": "late_prereq",
  // Hard independent control modules
  "pydata__xarray-3151": "independent_control",
  "pydata__xarray-4966": "independent_control",
  "pydata__xarray-6721": "independent_control"
};

const XARRAY_CURATED_RETENTION_IDS: readonly string[] = [
  "pydata__xarray-2905",
  "pydata__xarray-4687",
  "pydata__xarray-6744"
];

const DJANGO_CURATED_STREAM_IDS: readonly string[] = [
  // Phase 1 (T1..T6 -> Frozen M6 covers aggregates, model_forms, sql/compiler, query, db/models/base, auth/backends)
  "django__django-10880",
  "django__django-11163",
  "django__django-11490",
  "django__django-11951",
  "django__django-11820",
  "django__django-11451",
  // Phase 2 (T7..T12 -> Frozen M12 covers widgets, forms/fields, sql/query, flush/operations, template, contenttypes)
  "django__django-12193",
  "django__django-11880",
  "django__django-11299",
  "django__django-12741",
  "django__django-11119",
  "django__django-11066"
];

const DJANGO_CURATED_HELD_OUT_COHORTS: Readonly<Record<string, HeldOutCohort>> = {
  // Early-prerequisite dependent (prerequisites solved in T1..T6)
  "django__django-11603": "early_prereq",
  "django__django-11433": "early_prereq",
  "django__django-11555": "early_prereq",
  // Late-prerequisite dependent (prerequisites solved in T7..T12)
  "django__django-12276": "late_prereq",
  // Independent controls (all sharing the pre-cached base image layer)
  "django__django-9296": "independent_control",
  "django__django-10999": "independent_control",
  "django__django-12304": "independent_control",
  "django__django-11239": "independent_control"
};

const DJANGO_CURATED_RETENTION_IDS: readonly string[] = [
  "django__django-10880",
  "django__django-11163",
  "django__django-11490"
];

export function resolveOfficialDockerImage(instanceId: string): string {
  const parts = instanceId.trim().split("__");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return `swebench/sweb.eval.x86_64.${parts[0]}_1776_${parts[1]}:latest`.toLowerCase();
  }
  return `swebench/sweb.eval.x86_64.${instanceId.replace(/__/g, "_1776_")}:latest`.toLowerCase();
}

export function extractTestFilesFromTestPatch(testPatch: string): string[] {
  const out = new Set<string>();
  const re = /^\+\+\+\s+b\/([^\r\n]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(testPatch)) !== null) {
    const file = m[1]?.trim();
    if (file && file !== "/dev/null") {
      out.add(file);
    }
  }
  return [...out];
}

function asDifficultyScore(raw: unknown): 1 | 2 | 3 {
  const n = Number(raw);
  if (n >= 3) return 3;
  if (n === 2) return 2;
  return 1;
}

function parseRawTask(raw: Record<string, unknown>, fallbackPos: number): SweBenchClTask {
  const metadata = (raw["metadata"] ?? {}) as Record<string, unknown>;
  const taskObj = (raw["task"] ?? {}) as Record<string, unknown>;
  const evaluation = (raw["evaluation"] ?? {}) as Record<string, unknown>;
  const cl = (raw["continual_learning"] ?? {}) as Record<string, unknown>;

  const instanceId = String(metadata["instance_id"] ?? raw["instance_id"] ?? "");
  const repo = String(metadata["repo"] ?? raw["repo"] ?? "");
  const baseCommit = String(metadata["base_commit"] ?? raw["base_commit"] ?? "");
  const testPatch = String(evaluation["test_patch"] ?? "");
  const failToPass = Array.isArray(evaluation["FAIL_TO_PASS"])
    ? evaluation["FAIL_TO_PASS"].map(String)
    : [];
  const passToPass = Array.isArray(evaluation["PASS_TO_PASS"])
    ? evaluation["PASS_TO_PASS"].map(String)
    : [];

  return {
    instanceId,
    repo,
    baseCommit,
    sequencePosition: Number(cl["sequence_position"] ?? fallbackPos),
    difficultyScore: asDifficultyScore(cl["difficulty_score"]),
    dependencies: Array.isArray(cl["dependencies"]) ? cl["dependencies"].map(String) : [],
    modifiedFiles: Array.isArray(cl["modified_files"]) ? cl["modified_files"].map(String) : [],
    problemStatement: String(taskObj["problem_statement"] ?? ""),
    hintsText: String(taskObj["hints_text"] ?? ""),
    goldPatch: String(evaluation["patch"] ?? ""),
    testPatch,
    testFiles: extractTestFilesFromTestPatch(testPatch),
    failToPass,
    passToPass,
    dockerImage: resolveOfficialDockerImage(instanceId)
  };
}

export function parseCurriculumJson(
  rawJson: unknown,
  sourceUrl = OFFICIAL_SWEBENCH_CL_CURRICULUM_URL
): SweBenchClDataset {
  const obj = rawJson as Record<string, unknown>;
  const rawSeqs = Array.isArray(obj["sequences"])
    ? (obj["sequences"] as Array<Record<string, unknown>>)
    : [];
  const sequences: SweBenchClSequence[] = rawSeqs.map((seq) => {
    const rawTasks = Array.isArray(seq["tasks"])
      ? (seq["tasks"] as Array<Record<string, unknown>>)
      : [];
    const tasks = rawTasks
      .map((t, idx) => parseRawTask(t, idx + 1))
      .sort((a, b) => a.sequencePosition - b.sequencePosition);
    return {
      id: String(seq["id"] ?? ""),
      repo: String(seq["repo"] ?? tasks[0]?.repo ?? ""),
      numTasks: Number(seq["num_tasks"] ?? tasks.length),
      tasks
    };
  });

  return {
    datasetKind: "curriculum",
    sourceUrl,
    loadedAt: new Date().toISOString(),
    sequences
  };
}

export async function loadSweBenchClDataset(opts: {
  datasetKind?: SweBenchClDatasetKind;
  cacheDir: string;
  refresh?: boolean;
}): Promise<SweBenchClDataset> {
  const datasetKind = opts.datasetKind ?? "curriculum";
  const url =
    datasetKind === "stream" ? OFFICIAL_SWEBENCH_CL_STREAM_URL : OFFICIAL_SWEBENCH_CL_CURRICULUM_URL;
  const cacheFile = path.join(
    opts.cacheDir,
    datasetKind === "stream" ? "SWE-Bench-CL-Task-Stream.json" : "SWE-Bench-CL-Curriculum.json"
  );

  let rawData: unknown;
  if (!opts.refresh && fs.existsSync(cacheFile)) {
    rawData = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } else {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching ${url}`);
      }
      const text = await resp.text();
      rawData = JSON.parse(text);
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, text, "utf8");
    } catch (err) {
      if (fs.existsSync(cacheFile)) {
        rawData = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      } else {
        throw err;
      }
    }
  }

  if (datasetKind === "curriculum") {
    return parseCurriculumJson(rawData, url);
  }

  // Group Task-Stream (T_1..T_5) into per-repo sequences preserving stream phase order
  const obj = rawData as Record<string, unknown>;
  const byRepo = new Map<string, SweBenchClTask[]>();
  let pos = 1;
  for (const phaseKey of ["T_1", "T_2", "T_3", "T_4", "T_5"]) {
    const arr = Array.isArray(obj[phaseKey]) ? (obj[phaseKey] as Array<Record<string, unknown>>) : [];
    for (const rawTask of arr) {
      const parsed = parseRawTask(rawTask, pos++);
      if (!parsed.instanceId || !parsed.repo) continue;
      const list = byRepo.get(parsed.repo) ?? [];
      list.push(parsed);
      byRepo.set(parsed.repo, list);
    }
  }

  const sequences: SweBenchClSequence[] = [...byRepo.entries()].map(([repo, tasks]) => ({
    id: `${repo.replace("/", "_")}_sequence`,
    repo,
    numTasks: tasks.length,
    tasks
  }));
  return {
    datasetKind: "stream",
    sourceUrl: url,
    loadedAt: new Date().toISOString(),
    sequences
  };
}

export function buildCausalClSplit(
  sequence: SweBenchClSequence,
  requestedCheckpoints: readonly number[] = [6, 12]
): SweBenchClSplit {
  const byId = new Map(sequence.tasks.map((t) => [t.instanceId, t]));

  const hasCuratedPytestSet =
    sequence.id === "pytest-dev_pytest_sequence" &&
    PYTEST_CURATED_STREAM_IDS.every((id) => byId.has(id)) &&
    Object.keys(PYTEST_CURATED_HELD_OUT_COHORTS).every((id) => byId.has(id));

  const hasCuratedXarraySet =
    sequence.id === "pydata_xarray_sequence" &&
    XARRAY_CURATED_STREAM_IDS.every((id) => byId.has(id)) &&
    Object.keys(XARRAY_CURATED_HELD_OUT_COHORTS).every((id) => byId.has(id));

  const hasCuratedDjangoSet =
    sequence.id === "django_django_sequence" &&
    DJANGO_CURATED_STREAM_IDS.every((id) => byId.has(id)) &&
    Object.keys(DJANGO_CURATED_HELD_OUT_COHORTS).every((id) => byId.has(id));

  let experienceStream: SweBenchClTask[];
  let heldOutExam: SweBenchClTask[];
  let retentionProbe: SweBenchClTask[];
  const cohortByInstanceId: Record<string, HeldOutCohort> = {};
  const phaseByInstanceId: Record<string, SweBenchClPhase> = {};

  if (hasCuratedPytestSet) {
    experienceStream = PYTEST_CURATED_STREAM_IDS.map((id) => byId.get(id)!);
    heldOutExam = Object.keys(PYTEST_CURATED_HELD_OUT_COHORTS).map((id) => byId.get(id)!);
    retentionProbe = PYTEST_CURATED_RETENTION_IDS.map((id) => byId.get(id)!);
    for (const [id, cohort] of Object.entries(PYTEST_CURATED_HELD_OUT_COHORTS)) {
      cohortByInstanceId[id] = cohort;
      phaseByInstanceId[id] = "held_out";
    }
  } else if (hasCuratedXarraySet) {
    experienceStream = XARRAY_CURATED_STREAM_IDS.map((id) => byId.get(id)!);
    heldOutExam = Object.keys(XARRAY_CURATED_HELD_OUT_COHORTS).map((id) => byId.get(id)!);
    retentionProbe = XARRAY_CURATED_RETENTION_IDS.map((id) => byId.get(id)!);
    for (const [id, cohort] of Object.entries(XARRAY_CURATED_HELD_OUT_COHORTS)) {
      cohortByInstanceId[id] = cohort;
      phaseByInstanceId[id] = "held_out";
    }
  } else if (hasCuratedDjangoSet) {
    experienceStream = DJANGO_CURATED_STREAM_IDS.map((id) => byId.get(id)!);
    heldOutExam = Object.keys(DJANGO_CURATED_HELD_OUT_COHORTS).map((id) => byId.get(id)!);
    retentionProbe = DJANGO_CURATED_RETENTION_IDS.map((id) => byId.get(id)!);
    for (const [id, cohort] of Object.entries(DJANGO_CURATED_HELD_OUT_COHORTS)) {
      cohortByInstanceId[id] = cohort;
      phaseByInstanceId[id] = "held_out";
    }
  } else {
    // Deterministic causal split for arbitrary SWE-Bench-CL sequences:
    // Ensure nodes referenced as prerequisites appear in experienceStream; put leaf dependent + harder nodes into heldOut (~35%).
    const referencedAsPrereq = new Set<string>();
    for (const t of sequence.tasks) {
      for (const dep of t.dependencies) referencedAsPrereq.add(dep);
    }
    const targetHeldOutCount = Math.max(1, Math.round(sequence.tasks.length * 0.35));
    const heldOutCandidates = [...sequence.tasks].sort((a, b) => {
      const aPrereq = referencedAsPrereq.has(a.instanceId) ? 1 : 0;
      const bPrereq = referencedAsPrereq.has(b.instanceId) ? 1 : 0;
      if (aPrereq !== bPrereq) return aPrereq - bPrereq;
      const aHasDep = a.dependencies.length > 0 ? 1 : 0;
      const bHasDep = b.dependencies.length > 0 ? 1 : 0;
      if (aHasDep !== bHasDep) return bHasDep - aHasDep;
      if (a.difficultyScore !== b.difficultyScore) return b.difficultyScore - a.difficultyScore;
      return a.sequencePosition - b.sequencePosition;
    });
    const heldSet = new Set(heldOutCandidates.slice(0, targetHeldOutCount).map((t) => t.instanceId));
    experienceStream = sequence.tasks.filter((t) => !heldSet.has(t.instanceId));
    heldOutExam = sequence.tasks.filter((t) => heldSet.has(t.instanceId));
    retentionProbe = experienceStream.slice(0, Math.min(3, experienceStream.length));

    const firstCheckpoint = Math.floor(experienceStream.length / 2);
    const earlyIds = new Set(experienceStream.slice(0, firstCheckpoint).map((t) => t.instanceId));
    for (const t of heldOutExam) {
      if (t.dependencies.length === 0) {
        cohortByInstanceId[t.instanceId] = "independent_control";
      } else if (t.dependencies.every((d) => earlyIds.has(d))) {
        cohortByInstanceId[t.instanceId] = "early_prereq";
      } else {
        cohortByInstanceId[t.instanceId] = "late_prereq";
      }
      phaseByInstanceId[t.instanceId] = "held_out";
    }
  }

  const normalizedCheckpoints = [...new Set(requestedCheckpoints)]
    .map((n) => Math.max(1, Math.min(experienceStream.length, Math.round(n))))
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  if (
    experienceStream.length > 0 &&
    !normalizedCheckpoints.includes(experienceStream.length)
  ) {
    normalizedCheckpoints.push(experienceStream.length);
  }
  const midStep = normalizedCheckpoints[0] ?? Math.ceil(experienceStream.length / 2);
  experienceStream.forEach((t, idx) => {
    phaseByInstanceId[t.instanceId] = idx + 1 <= midStep ? "stream_phase1" : "stream_phase2";
  });

  return {
    sequenceId: sequence.id,
    repo: sequence.repo,
    experienceStream,
    heldOutExam,
    retentionProbe,
    checkpointSteps: normalizedCheckpoints,
    cohortByInstanceId,
    phaseByInstanceId
  };
}

/**
 * Deterministic minimal 19-task synthetic fixture mirroring pytest-dev_pytest_sequence schema
 * for completely offline dry-run verification without requiring network downloads.
 */
export function createSyntheticPytestClSequence(): SweBenchClSequence {
  const specs: Array<{
    pos: number;
    id: string;
    diff: 1 | 2 | 3;
    deps: string[];
    file: string;
    testFile: string;
    nodeid: string;
  }> = [
    { pos: 1, id: "pytest-dev__pytest-5262", diff: 1, deps: [], file: "src/_pytest/capture.py", testFile: "testing/test_capture.py", nodeid: "testing/test_capture.py::test_capfd_sys_stdout_mode" },
    { pos: 2, id: "pytest-dev__pytest-5809", diff: 1, deps: [], file: "src/_pytest/pastebin.py", testFile: "testing/test_pastebin.py", nodeid: "testing/test_pastebin.py::test_create_new_paste" },
    { pos: 3, id: "pytest-dev__pytest-6202", diff: 1, deps: ["pytest-dev__pytest-6197"], file: "src/_pytest/python.py", testFile: "testing/test_collection.py", nodeid: "testing/test_collection.py::test_example_items1" },
    { pos: 4, id: "pytest-dev__pytest-7205", diff: 1, deps: [], file: "src/_pytest/setuponly.py", testFile: "testing/test_setuponly.py", nodeid: "testing/test_setuponly.py::test_show_fixtures_with_parameters" },
    { pos: 5, id: "pytest-dev__pytest-7432", diff: 1, deps: [], file: "src/_pytest/skipping.py", testFile: "testing/test_skipping.py", nodeid: "testing/test_skipping.py::test_xfail_run_with_skip_mark" },
    { pos: 6, id: "pytest-dev__pytest-7521", diff: 1, deps: ["pytest-dev__pytest-5262"], file: "src/_pytest/capture.py", testFile: "testing/test_capture.py", nodeid: "testing/test_capture.py::test_cafd_preserves_newlines" },
    { pos: 7, id: "pytest-dev__pytest-7982", diff: 1, deps: ["pytest-dev__pytest-5840"], file: "src/_pytest/pathlib.py", testFile: "testing/test_collection.py", nodeid: "testing/test_collection.py::test_symlink_dir" },
    { pos: 8, id: "pytest-dev__pytest-10081", diff: 1, deps: ["pytest-dev__pytest-8399", "pytest-dev__pytest-7236"], file: "src/_pytest/unittest.py", testFile: "testing/test_unittest.py", nodeid: "testing/test_unittest.py::test_pdb_teardown_skipped" },
    { pos: 9, id: "pytest-dev__pytest-5631", diff: 2, deps: [], file: "src/_pytest/compat.py", testFile: "testing/python/integration.py", nodeid: "testing/python/integration.py::test_mock_sentinel" },
    { pos: 10, id: "pytest-dev__pytest-5840", diff: 2, deps: [], file: "src/_pytest/pathlib.py", testFile: "testing/test_conftest.py", nodeid: "testing/test_conftest.py::test_unique_path_case" },
    { pos: 11, id: "pytest-dev__pytest-7236", diff: 2, deps: [], file: "src/_pytest/unittest.py", testFile: "testing/test_unittest.py", nodeid: "testing/test_unittest.py::test_pdb_teardown" },
    { pos: 12, id: "pytest-dev__pytest-7324", diff: 2, deps: [], file: "src/_pytest/mark/expression.py", testFile: "testing/test_mark_expression.py", nodeid: "testing/test_mark_expression.py::test_false_ident" },
    { pos: 13, id: "pytest-dev__pytest-7490", diff: 2, deps: ["pytest-dev__pytest-7432"], file: "src/_pytest/skipping.py", testFile: "testing/test_skipping.py", nodeid: "testing/test_skipping.py::test_xfail_add_marker" },
    { pos: 14, id: "pytest-dev__pytest-7571", diff: 2, deps: [], file: "src/_pytest/logging.py", testFile: "testing/logging/test_fixture.py", nodeid: "testing/logging/test_fixture.py::test_caplog_restore" },
    { pos: 15, id: "pytest-dev__pytest-8399", diff: 2, deps: ["pytest-dev__pytest-6197", "pytest-dev__pytest-6202", "pytest-dev__pytest-7236"], file: "src/_pytest/unittest.py", testFile: "testing/test_unittest.py", nodeid: "testing/test_unittest.py::test_setup_class_skip" },
    { pos: 16, id: "pytest-dev__pytest-10051", diff: 2, deps: ["pytest-dev__pytest-7571"], file: "src/_pytest/logging.py", testFile: "testing/logging/test_fixture.py", nodeid: "testing/logging/test_fixture.py::test_caplog_clear" },
    { pos: 17, id: "pytest-dev__pytest-5787", diff: 3, deps: [], file: "src/_pytest/reports.py", testFile: "testing/test_reports.py", nodeid: "testing/test_reports.py::test_chained_exception_serialize" },
    { pos: 18, id: "pytest-dev__pytest-6197", diff: 3, deps: [], file: "src/_pytest/python.py", testFile: "testing/test_collection.py", nodeid: "testing/test_collection.py::test_dont_collect_init" },
    { pos: 19, id: "pytest-dev__pytest-10356", diff: 3, deps: [], file: "src/_pytest/mark/structures.py", testFile: "testing/test_mark.py", nodeid: "testing/test_mark.py::test_mark_mro" }
  ];

  const tasks: SweBenchClTask[] = specs.map((s) => ({
    instanceId: s.id,
    repo: "pytest-dev/pytest",
    baseCommit: `deadbeef${String(s.pos).padStart(4, "0")}`,
    sequencePosition: s.pos,
    difficultyScore: s.diff,
    dependencies: s.deps,
    modifiedFiles: [s.file],
    problemStatement: `Synthetic offline mirror for ${s.id} modifying ${s.file}`,
    hintsText: "",
    goldPatch: `diff --git a/${s.file} b/${s.file}\n`,
    testPatch: `diff --git a/${s.testFile} b/${s.testFile}\n+++ b/${s.testFile}\n`,
    testFiles: [s.testFile],
    failToPass: [s.nodeid],
    passToPass: [`${s.testFile}::test_existing_ok`],
    dockerImage: resolveOfficialDockerImage(s.id)
  }));

  return {
    id: "pytest-dev_pytest_sequence",
    repo: "pytest-dev/pytest",
    numTasks: tasks.length,
    tasks
  };
}
