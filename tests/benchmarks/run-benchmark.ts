import { formatAt18Report, runAt18Benchmark } from "./runner.js";

async function main(): Promise<void> {
  const report = await runAt18Benchmark();
  const asJson = process.argv.includes("--json");
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatAt18Report(report)}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`AT-18 benchmark failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
