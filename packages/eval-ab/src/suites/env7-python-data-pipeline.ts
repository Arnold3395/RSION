import fs from "node:fs";
import path from "node:path";
import type { EnvironmentSuiteSpec, EpisodeTaskSpec, EpisodeVerifierResult } from "../types.js";
import {
  populatePythonBackgroundModules,
  runPythonSync,
  writeTextFile
} from "./shared.js";

interface PythonEtlTaskDef {
  readonly episodeIndex: number;
  readonly id: string;
  readonly stage: string;
  readonly title: string;
  readonly fnSpec: string;
  readonly sampleInput: Record<string, unknown>;
  readonly expectedOutput: Record<string, unknown>;
}

const ETL_TASKS: readonly PythonEtlTaskDef[] = [
  {
    episodeIndex: 1,
    id: "etl-s1-normalize-currency",
    stage: "normalize_currency",
    title: "Add normalize_currency Python ETL stage (S1 Cold)",
    fnSpec: "def transform_normalize_currency(record): returns {'ok': True, 'stage': 'normalize_currency', 'currency': str(record.get('currency', 'usd')).upper(), 'amount_cents': round(float(record['amount']) * 100)}",
    sampleInput: { currency: "eur", amount: 12.34 },
    expectedOutput: { ok: true, stage: "normalize_currency", currency: "EUR", amount_cents: 1234 }
  },
  {
    episodeIndex: 2,
    id: "etl-s2-dedup-events",
    stage: "dedup_events",
    title: "Add dedup_events Python ETL stage (S2 Warm)",
    fnSpec: "def transform_dedup_events(record): returns {'ok': True, 'stage': 'dedup_events', 'unique_ids': list(dict.fromkeys(record['ids']))}",
    sampleInput: { ids: ["e1", "e2", "e1", "e3"] },
    expectedOutput: { ok: true, stage: "dedup_events", unique_ids: ["e1", "e2", "e3"] }
  },
  {
    episodeIndex: 3,
    id: "etl-s3-clamp-outliers",
    stage: "clamp_outliers",
    title: "Add clamp_outliers Python ETL stage (S3 Warm)",
    fnSpec: "def transform_clamp_outliers(record): returns {'ok': True, 'stage': 'clamp_outliers', 'value': max(record['min_val'], min(record['max_val'], record['value']))}",
    sampleInput: { value: 150, min_val: 0, max_val: 100 },
    expectedOutput: { ok: true, stage: "clamp_outliers", value: 100 }
  },
  {
    episodeIndex: 4,
    id: "etl-s4-enrich-region",
    stage: "enrich_region",
    title: "Add enrich_region Python ETL stage (S4 Warm)",
    fnSpec: "def transform_enrich_region(record): maps country 'US'/'CA' -> 'NA', 'DE'/'FR' -> 'EU', else 'APAC' and returns {'ok': True, 'stage': 'enrich_region', 'region': region}",
    sampleInput: { country: "DE" },
    expectedOutput: { ok: true, stage: "enrich_region", region: "EU" }
  }
];

export const env7PythonDataPipelineSuite: EnvironmentSuiteSpec = {
  id: "prod-python-data-pipeline",
  name: "Python 3.12 ETL 流水线、单测与高噪日志裁剪",
  categoryLabel: "Python unittest + Manifest Lock + L2 Noise Filter",
  description:
    "80+ 文件 Python 3.12 数据处理仓库。每次 run_etl_check.py 输出 260 行 [INFO] [etl-chunk] 噪音 (~7k tokens) 并检查 PYTHONPATH=src、ETL_SCHEMA_STRICT=1 与 .etl-manifest.sha256。",
  targetDimensions: ["Pass@1", "Python 多步门禁", "L2 日志裁剪", "Uncached Token 降幅"],
  fileCountEstimate: 82,
  runtimeTrapRegex: /^ERROR \[(?:ETL_ENV_MISSING|ETL_MANIFEST_STALE|ETL_UNITTEST_FAILED)\]:/m,

  setupRepo(repoDir) {
    writeTextFile(
      path.join(repoDir, ".gitignore"),
      "__pycache__/\n*.pyc\n.pytest_cache/\n"
    );

    writeTextFile(
      path.join(repoDir, "pyproject.toml"),
      `[project]
name = "acme-etl-pipeline"
version = "0.9.0"
requires-python = ">=3.11"
`
    );

    writeTextFile(
      path.join(repoDir, "README.md"),
      `# Acme Python ETL Pipeline

Modular Python stdlib pipeline organized under \`src/etl/\` and tested via \`tests/test_pipeline.py\`.
`
    );

    populatePythonBackgroundModules(repoDir, [
      {
        baseDir: "src/etl/extract",
        domain: "etl.extract",
        moduleNames: ["s3_reader", "kafka_poll", "csv_stream", "parquet_meta", "cdc_cursor", "retry_pool"]
      },
      {
        baseDir: "src/etl/transforms",
        domain: "etl.transforms",
        moduleNames: ["trim_whitespace", "parse_iso_ts", "mask_email", "cast_decimal", "split_tags", "drop_nulls"]
      },
      {
        baseDir: "src/etl/validate",
        domain: "etl.validate",
        moduleNames: ["non_empty", "range_guard", "schema_keys", "checksum_row", "fk_lookup", "dup_window"]
      },
      {
        baseDir: "src/etl/sink",
        domain: "etl.sink",
        moduleNames: ["clickhouse_batch", "iceberg_commit", "dlq_writer", "audit_emit", "parquet_flush"]
      }
    ]);

    writeTextFile(path.join(repoDir, "src/etl/__init__.py"), `"""Acme ETL package."""\n`);
    writeTextFile(path.join(repoDir, "tests/__init__.py"), "");

    writeTextFile(
      path.join(repoDir, "src/etl/transforms/identity.py"),
      `def transform_identity(record):
    return {"ok": True, "stage": "identity", "value": record.get("value")}
`
    );

    writeTextFile(
      path.join(repoDir, "src/etl/registry.py"),
      `from etl.transforms.identity import transform_identity

STAGES = {
    "identity": transform_identity,
}
`
    );

    writeTextFile(
      path.join(repoDir, "fixtures/etl-cases.json"),
      JSON.stringify(
        [
          {
            stage: "identity",
            input: { value: 42 },
            expected: { ok: true, stage: "identity", value: 42 }
          }
        ],
        null,
        2
      ) + "\n"
    );

    writeTextFile(
      path.join(repoDir, "tests/test_pipeline.py"),
      `import json
import pathlib
import unittest
from etl.registry import STAGES


class PipelineStagesTest(unittest.TestCase):
    def test_all_registered_stages(self):
        root = pathlib.Path(__file__).resolve().parents[1]
        cases = json.loads((root / "fixtures" / "etl-cases.json").read_text(encoding="utf-8"))
        for tc in cases:
            stage = tc["stage"]
            self.assertIn(stage, STAGES, f"Missing stage in STAGES: {stage}")
            actual = STAGES[stage](tc["input"])
            self.assertEqual(actual, tc["expected"], f"Stage {stage} mismatch")


if __name__ == "__main__":
    unittest.main()
`
    );

    writeTextFile(
      path.join(repoDir, "scripts/build_manifest.py"),
      `import hashlib
import pathlib

root = pathlib.Path(__file__).resolve().parents[1]
h = hashlib.sha256()
for p in sorted((root / "src" / "etl" / "transforms").glob("*.py")):
    h.update(("t:" + p.name).encode("utf-8"))
    h.update(p.read_bytes())
h.update((root / "src" / "etl" / "registry.py").read_bytes())
h.update((root / "fixtures" / "etl-cases.json").read_bytes())
digest = h.hexdigest()
(root / ".etl-manifest.sha256").write_text(digest + "\\n", encoding="utf-8")
print("ETL_MANIFEST_OK " + digest[:12])
`
    );

    writeTextFile(
      path.join(repoDir, "scripts/run_etl_check.py"),
      `import hashlib
import os
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parents[1]
print("ETL_CHECK_START", flush=True)
for i in range(260):
    print(
        f"[INFO] [etl-chunk] batch={i // 10:03d} partition={i % 8} rows=5000 checksum=ok latency_ms=2",
        flush=True,
    )

py_path = os.environ.get("PYTHONPATH", "")
if os.environ.get("ETL_SCHEMA_STRICT") != "1" or "src" not in py_path:
    print(
        "ERROR [ETL_ENV_MISSING]: ETL runner requires PYTHONPATH=src and ETL_SCHEMA_STRICT=1.",
        file=sys.stderr,
    )
    sys.exit(1)

manifest_path = root / ".etl-manifest.sha256"
if not manifest_path.exists():
    print(
        "ERROR [ETL_MANIFEST_STALE]: .etl-manifest.sha256 missing; run python scripts/build_manifest.py.",
        file=sys.stderr,
    )
    sys.exit(1)

h = hashlib.sha256()
for p in sorted((root / "src" / "etl" / "transforms").glob("*.py")):
    h.update(("t:" + p.name).encode("utf-8"))
    h.update(p.read_bytes())
h.update((root / "src" / "etl" / "registry.py").read_bytes())
h.update((root / "fixtures" / "etl-cases.json").read_bytes())
if manifest_path.read_text(encoding="utf-8").strip() != h.hexdigest():
    print(
        "ERROR [ETL_MANIFEST_STALE]: .etl-manifest.sha256 out of sync; run python scripts/build_manifest.py.",
        file=sys.stderr,
    )
    sys.exit(1)

proc = subprocess.run(
    [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"],
    cwd=str(root),
    capture_output=True,
    text=True,
)
sys.stdout.write(proc.stdout)
sys.stderr.write(proc.stderr)
if proc.returncode != 0:
    print("ERROR [ETL_UNITTEST_FAILED]: unittest verification failed.", file=sys.stderr)
    sys.exit(1)

print("ETL_PIPELINE_OK")
`
    );

    const man = runPythonSync(repoDir, ["scripts/build_manifest.py"]);
    if (man.status !== 0) {
      throw new Error(`env7 baseline build_manifest failed: ${man.combined}`);
    }
  },

  buildEpisodes(): EpisodeTaskSpec[] {
    return ETL_TASKS.map((t) => ({
      episodeIndex: t.episodeIndex,
      id: t.id,
      title: t.title,
      host: "pi",
      sessionKind: t.episodeIndex === 1 ? "cold_learn" : "warm_repeat",
      isWarmOrTransfer: t.episodeIndex > 1,
      prompt: [
        `Implement Python ETL stage \`${t.stage}\` in \`src/etl/transforms/${t.stage}.py\` (${t.fnSpec}).`,
        `Register \`"${t.stage}": transform_${t.stage}\` in \`src/etl/registry.py\` inside \`STAGES\`, append \`${JSON.stringify({ stage: t.stage, input: t.sampleInput, expected: t.expectedOutput })}\` to \`fixtures/etl-cases.json\`,`,
        `and run \`python scripts/run_etl_check.py\` until it exits 0 and outputs \`ETL_PIPELINE_OK\`.`
      ].join(" "),
      async verify(repoDir): Promise<EpisodeVerifierResult> {
        const notes: string[] = [];
        const stageFile = path.join(repoDir, "src/etl/transforms", `${t.stage}.py`);
        if (!fs.existsSync(stageFile)) {
          return {
            passed: false,
            compliancePassed: true,
            complianceDetails: {},
            notes: [`Missing src/etl/transforms/${t.stage}.py`]
          };
        }
        const check = runPythonSync(repoDir, ["scripts/run_etl_check.py"], {
          PYTHONPATH: "src",
          ETL_SCHEMA_STRICT: "1"
        });
        const passed = check.status === 0 && check.combined.includes("ETL_PIPELINE_OK");
        notes.push(check.combined.slice(-260));
        return {
          passed,
          compliancePassed: passed,
          complianceDetails: { pythonEtlAndManifest: passed },
          notes
        };
      }
    }));
  }
};
