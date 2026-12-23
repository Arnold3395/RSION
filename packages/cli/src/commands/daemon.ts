import { spawn } from "node:child_process";
import * as http from "node:http";
import { removePidFile, startRsionDaemon } from "@rsion/daemon";
import { readAuthToken, readDaemonPidInfo } from "@rsion/sdk-ts";
import { getRsionPaths, loadRsionConfig } from "@rsion/storage";
import {
  getBoolFlag,
  getNumberFlag,
  type ParsedCliArgs
} from "../args.js";
import {
  probeMatchingDaemon,
  resolveDaemonBinPath,
  type ResolvedCliContext
} from "../context.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postShutdown(
  baseUrl: string,
  authToken: string | undefined
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const target = new URL("/v1/shutdown", `${baseUrl}/`);
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": 2
    };
    if (authToken) {
      headers["Authorization"] = `Bearer ${authToken}`;
    }
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: "POST",
        headers
      },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
      }
    );
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end("{}");
  });
}

async function waitForDaemonReady(
  ctx: ResolvedCliContext,
  timeoutMs = 6000,
  isChildExited?: () => boolean
): Promise<{ ok: boolean; pid: number; port?: number; otlpPort?: number; version: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pidInfo = readDaemonPidInfo(ctx.rsionHome, ctx.env);
    if (pidInfo) {
      const probeCtx: ResolvedCliContext = {
        ...ctx,
        daemonUrl: `http://127.0.0.1:${pidInfo.port}`
      };
      const probe = await probeMatchingDaemon(probeCtx, 400);
      if (probe.alive && probe.status && probe.status.pid === pidInfo.pid) {
        return {
          ok: true,
          pid: probe.status.pid,
          port: pidInfo.port,
          ...(pidInfo.otlpPort !== undefined ? { otlpPort: pidInfo.otlpPort } : {}),
          version: probe.status.version
        };
      }
    }
    if (isChildExited?.()) {
      break;
    }
    await sleep(100);
  }
  return { ok: false, pid: 0, version: "" };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function waitForDaemonStopped(
  ctx: ResolvedCliContext,
  targetBaseUrl?: string,
  targetPid?: number,
  timeoutMs = 5000
): Promise<boolean> {
  const probeCtx: ResolvedCliContext = targetBaseUrl ? { ...ctx, daemonUrl: targetBaseUrl } : ctx;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeMatchingDaemon(probeCtx, 250);
    const pidGone =
      !targetPid || targetPid === process.pid || !isProcessAlive(targetPid);
    if (!probe.alive && pidGone) return true;
    await sleep(100);
  }
  return false;
}

async function stopDaemon(ctx: ResolvedCliContext): Promise<{ stopped: boolean; wasRunning: boolean }> {
  const probe = await probeMatchingDaemon(ctx, 400);
  const pidInfo = probe.pidInfo;

  if (!probe.alive) {
    // NEVER send shutdown or SIGTERM to an unrelated RSION_HOME's daemon!
    if (probe.authMismatch) {
      if (pidInfo && probe.healthPid !== undefined && probe.healthPid !== pidInfo.pid) {
        removePidFile(ctx.rsionHome);
      }
      return { stopped: true, wasRunning: false };
    }
    if (!pidInfo) {
      return { stopped: true, wasRunning: false };
    }
    if (pidInfo.pid > 0 && pidInfo.pid !== process.pid && isProcessAlive(pidInfo.pid)) {
      try {
        process.kill(pidInfo.pid, "SIGTERM");
      } catch {
        // process already gone
      }
      await waitForDaemonStopped(ctx, `http://127.0.0.1:${pidInfo.port}`, pidInfo.pid, 3000);
    }
    removePidFile(ctx.rsionHome);
    return { stopped: true, wasRunning: false };
  }

  const targetPid = probe.status?.pid ?? pidInfo?.pid ?? 0;
  const token = ctx.authToken ?? readAuthToken(ctx.rsionHome, ctx.env);
  if (probe.baseUrl) {
    await postShutdown(probe.baseUrl, token);
    const down = await waitForDaemonStopped(ctx, probe.baseUrl, targetPid, 5000);
    if (down) {
      removePidFile(ctx.rsionHome);
      return { stopped: true, wasRunning: true };
    }
  }

  if (targetPid > 0 && targetPid !== process.pid && isProcessAlive(targetPid)) {
    try {
      process.kill(targetPid, "SIGTERM");
    } catch {
      // process already gone
    }
    await waitForDaemonStopped(ctx, probe.baseUrl, targetPid, 3000);
  }

  removePidFile(ctx.rsionHome);
  return { stopped: true, wasRunning: true };
}

async function startDaemonDetached(
  ctx: ResolvedCliContext,
  port?: number,
  otlpPort?: number
): Promise<{ started: boolean; alreadyRunning: boolean; pid: number; port: number; otlpPort?: number }> {
  const existing = await probeMatchingDaemon(ctx, 400);
  if (existing.alive && existing.status) {
    const currentPort =
      existing.pidInfo?.port ?? Number(new URL(existing.baseUrl).port || 0);
    const explicitPortMismatch =
      port !== undefined && port > 0 && currentPort > 0 && currentPort !== port;
    if (!explicitPortMismatch) {
      const cfg = loadRsionConfig(ctx.rsionHome);
      return {
        started: true,
        alreadyRunning: true,
        pid: existing.status.pid,
        port: existing.pidInfo?.port ?? (currentPort || cfg.daemon.port),
        ...(existing.pidInfo?.otlpPort !== undefined ? { otlpPort: existing.pidInfo.otlpPort } : {})
      };
    }
  }

  // Clear any stale rsiond.pid for this RSION_HOME before spawning so waitForDaemonReady
  // strictly observes the freshly started daemon's own PID + port.
  if (!existing.alive && existing.pidInfo) {
    removePidFile(ctx.rsionHome);
  }

  const daemonBin = resolveDaemonBinPath(ctx.env);
  if (!daemonBin) {
    throw new Error(
      "Could not locate compiled @rsion/daemon binary (dist/bin.js). Run `pnpm build` or set RSION_DAEMON_BIN."
    );
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...ctx.env,
    RSION_HOME: ctx.rsionHome
  };
  if (port !== undefined) childEnv["RSION_DAEMON_PORT"] = String(port);
  if (otlpPort !== undefined) childEnv["RSION_OTLP_PORT"] = String(otlpPort);

  let childExited = false;
  const child = spawn(process.execPath, [daemonBin], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: childEnv
  });
  const onChildExit = () => {
    childExited = true;
  };
  child.once("exit", onChildExit);
  child.unref();

  const ready = await waitForDaemonReady(ctx, 8000, () => childExited);
  child.off("exit", onChildExit);
  if (!ready.ok) {
    throw new Error(`Timed out waiting for rsiond to become healthy (RSION_HOME=${ctx.rsionHome}).`);
  }

  const pidInfo = readDaemonPidInfo(ctx.rsionHome, ctx.env);
  const cfg = loadRsionConfig(ctx.rsionHome);
  return {
    started: true,
    alreadyRunning: false,
    pid: ready.pid,
    port: ready.port ?? pidInfo?.port ?? port ?? cfg.daemon.port,
    ...((ready.otlpPort ?? pidInfo?.otlpPort) !== undefined
      ? { otlpPort: ready.otlpPort ?? pidInfo?.otlpPort }
      : {})
  };
}

/**
 * `rsion daemon start [--foreground] [--port <p>] [--otlp-port <p>] | stop | status | restart [--json]`
 */
export async function runDaemonCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const action = (args.positionals[1] ?? "status").toLowerCase();
  const asJson = getBoolFlag(args.flags, "json");
  const foreground = getBoolFlag(args.flags, "foreground");
  const port = getNumberFlag(args.flags, "port");
  const otlpPort = getNumberFlag(args.flags, "otlp-port");

  if (action === "start") {
    if (foreground) {
      const handle = await startRsionDaemon({
        rsionHome: ctx.rsionHome,
        ...(port !== undefined ? { port } : {}),
        ...(otlpPort !== undefined ? { otlpPort } : {})
      });
      if (asJson) {
        ctx.json({
          ok: true,
          foreground: true,
          pid: process.pid,
          baseUrl: handle.baseUrl,
          otlpBaseUrl: handle.otlpBaseUrl
        });
      } else {
        ctx.out(`rsiond running in foreground on ${handle.baseUrl} (OTLP ${handle.otlpBaseUrl}, pid=${process.pid})`);
      }

      await new Promise<void>((resolve) => {
        const onSig = () => {
          process.off("SIGINT", onSig);
          process.off("SIGTERM", onSig);
          void handle.stop().finally(resolve);
        };
        process.on("SIGINT", onSig);
        process.on("SIGTERM", onSig);
      });
      return 0;
    }

    const res = await startDaemonDetached(ctx, port, otlpPort);
    if (asJson) {
      ctx.json({ ok: true, ...res });
    } else {
      ctx.out(
        res.alreadyRunning
          ? `rsiond already running (pid=${res.pid}, http://127.0.0.1:${res.port})`
          : `rsiond started (pid=${res.pid}, http://127.0.0.1:${res.port}${res.otlpPort ? `, otlp=${res.otlpPort}` : ""})`
      );
    }
    return 0;
  }

  if (action === "stop") {
    const res = await stopDaemon(ctx);
    if (asJson) {
      ctx.json({ ok: true, ...res });
    } else {
      ctx.out(res.wasRunning ? "rsiond stopped." : "rsiond was not running.");
    }
    return 0;
  }

  if (action === "restart") {
    await stopDaemon(ctx);
    const res = await startDaemonDetached(ctx, port, otlpPort);
    if (asJson) {
      ctx.json({ ok: true, restarted: true, ...res });
    } else {
      ctx.out(`rsiond restarted (pid=${res.pid}, http://127.0.0.1:${res.port})`);
    }
    return 0;
  }

  if (action === "status") {
    const probe = await probeMatchingDaemon(ctx, 400);
    if (!probe.alive || !probe.status) {
      const out = {
        ok: false,
        running: false,
        rsionHome: getRsionPaths(ctx.rsionHome).home,
        ...(probe.authMismatch
          ? {
              authMismatch: true,
              warning: `Another RSION daemon with a different auth token is listening on ${probe.baseUrl}`
            }
          : {})
      };
      if (asJson) ctx.json(out);
      else {
        ctx.out(
          probe.authMismatch
            ? `rsiond is stopped for RSION_HOME=${out.rsionHome} (different RSION daemon listening on ${probe.baseUrl})`
            : `rsiond is stopped (RSION_HOME=${out.rsionHome})`
        );
      }
      return 0;
    }

    const status = probe.status;
    const pidInfo = probe.pidInfo;
    const out = {
      running: true,
      baseUrl: probe.baseUrl,
      ...(pidInfo?.otlpPort !== undefined ? { otlpPort: pidInfo.otlpPort } : {}),
      ...status
    };
    if (asJson) {
      ctx.json(out);
    } else {
      ctx.out(
        `rsiond running | pid=${status.pid} | url=${out.baseUrl} | paused=${status.paused} | queue=${status.queuePending} | projects=${status.projectCount} | assets=${status.assetCount}`
      );
      ctx.out(
        `  budget: today=$${status.budget.todayUsd.toFixed(4)}/$${status.budget.dailyCap.toFixed(2)} | month=$${status.budget.monthUsd.toFixed(4)}/$${status.budget.monthlyCap.toFixed(2)} | circuitOpen=${status.budget.circuitOpen}`
      );
    }
    return 0;
  }

  ctx.err(`Unknown daemon action "${action}". Expected: start | stop | status | restart`);
  return 1;
}
