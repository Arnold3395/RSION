#!/usr/bin/env node
import { startRsionDaemon } from "./server.js";

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const rsionHome = parseArg("--rsion-home") ?? process.env["RSION_HOME"];
  const portRaw = parseArg("--port") ?? process.env["RSION_DAEMON_PORT"];
  const otlpPortRaw = parseArg("--otlp-port") ?? process.env["RSION_OTLP_PORT"];

  const daemon = await startRsionDaemon({
    rsionHome,
    port: portRaw !== undefined ? Number(portRaw) : undefined,
    otlpPort: otlpPortRaw !== undefined ? Number(otlpPortRaw) : undefined
  });

  process.stderr.write(
    `[rsiond] listening on ${daemon.baseUrl} (OTLP: ${daemon.otlpBaseUrl || "disabled"}, pid=${process.pid})\n`
  );

  const handleSignal = () => {
    void daemon.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
}

main().catch((err) => {
  process.stderr.write(`[rsiond] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
