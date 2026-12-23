import * as http from "node:http";
import { WorkspaceProjector } from "@rsion/projector";
import { resolveProjectScope } from "@rsion/scope";
import { RsionHttpError, readAuthToken } from "@rsion/sdk-ts";
import {
  RsionStore,
  getRsionPaths,
  loadRsionConfig,
  openDatabase
} from "@rsion/storage";
import type { AssetStatus, AssetType, DualLayerAsset } from "@rsion/uhal";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  type ParsedCliArgs
} from "../args.js";
import {
  createCliClient,
  probeMatchingDaemon,
  withOfflineWriteLock,
  withReadOnlyStore,
  type ResolvedCliContext
} from "../context.js";

async function fetchJsonWithAuth(
  baseUrl: string,
  reqPath: string,
  authToken: string | undefined
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const target = new URL(reqPath, `${baseUrl}/`);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (authToken) headers["Authorization"] = `Bearer ${authToken}`;
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => {
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          let body: Record<string, unknown> = {};
          if (text) {
            try {
              body = JSON.parse(text) as Record<string, unknown>;
            } catch {
              body = { raw: text };
            }
          }
          resolve({ statusCode: res.statusCode ?? 0, body });
        });
      }
    );
    req.setTimeout(5000, () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

function findAssetOffline(store: RsionStore, idOrSlug: string, projectId?: string): DualLayerAsset | undefined {
  const direct = store.getAsset(idOrSlug);
  if (direct) return direct;
  if (projectId) {
    const bySlug = store.getAssetBySlug(projectId, idOrSlug);
    if (bySlug) return bySlug;
  }
  return store.listAssets({ includeMuted: true, limit: 1000 }).find((a) => a.slug === idOrSlug);
}

function formatAssetTableRow(asset: DualLayerAsset): string {
  const flags = [asset.pinned ? "PIN" : "", asset.muted ? "MUTE" : ""].filter(Boolean).join(",");
  return `${asset.assetId}  ${asset.slug}  [${asset.assetType}/${asset.status}]  v${asset.version}  conf=${asset.confidence.toFixed(2)}  hits=${asset.hitCount}  roi=${asset.roiTokensSaved}tok${flags ? `  (${flags})` : ""}`;
}

export async function runStatusCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const asJson = getBoolFlag(args.flags, "json");
  const probe = await probeMatchingDaemon(ctx, 400);
  if (probe.alive && probe.status) {
    const status = probe.status;
    if (asJson) {
      ctx.json({ running: true, source: "daemon", ...status });
    } else {
      ctx.out(
        `RSION daemon running (pid=${status.pid}, paused=${status.paused}, projects=${status.projectCount}, assets=${status.assetCount}, queue=${status.queuePending})`
      );
      ctx.out(
        `  Budget: today=$${status.budget.todayUsd.toFixed(4)}/$${status.budget.dailyCap.toFixed(2)} | month=$${status.budget.monthUsd.toFixed(4)}/$${status.budget.monthlyCap.toFixed(2)} | circuitOpen=${status.budget.circuitOpen}`
      );
    }
    return 0;
  }

  // Stopped (or auth-mismatched unrelated daemon): read-only SQLite fallback (TECH_SPEC §3.1)
  const cfg = loadRsionConfig(ctx.rsionHome);
  const offline = withReadOnlyStore(ctx.rsionHome, (store) => {
    const spend = store.getSpendSnapshot();
    return {
      projectCount: store.listProjects(1000).length,
      assetCount: store.listAssets({ includeMuted: true, limit: 5000 }).length,
      todayUsd: spend.todayUsd,
      monthUsd: spend.monthUsd
    };
  });

  const summary = {
    ok: true,
    running: false,
    source: offline ? "readonly_sqlite" : "uninitialized",
    ...(probe.authMismatch ? { authMismatch: true } : {}),
    projectCount: offline?.projectCount ?? 0,
    assetCount: offline?.assetCount ?? 0,
    budget: {
      todayUsd: offline?.todayUsd ?? 0,
      monthUsd: offline?.monthUsd ?? 0,
      dailyCap: cfg.budget.dailyUsdCap,
      monthlyCap: cfg.budget.monthlyUsdCap,
      circuitOpen:
        (offline?.todayUsd ?? 0) >= cfg.budget.dailyUsdCap ||
        (offline?.monthUsd ?? 0) >= cfg.budget.monthlyUsdCap
    }
  };
  if (asJson) {
    ctx.json(summary);
  } else {
    ctx.out(
      `RSION daemon stopped (offline read-only view: projects=${summary.projectCount}, assets=${summary.assetCount})`
    );
  }
  return 0;
}

export async function runStatsCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const projectId = getStringFlag(args.flags, "project");
  const days = getNumberFlag(args.flags, "days") ?? 14;
  const asJson = getBoolFlag(args.flags, "json");

  const probe = await probeMatchingDaemon(ctx, 400);
  const client = createCliClient(ctx);
  try {
    let stats: Record<string, unknown>;
    let avgBreakEvenRatio = 0;

    if (probe.alive) {
      const liveStats = await client.stats({ ...(projectId ? { projectId } : {}), days });
      const { assets } = await client.listAssets({ ...(projectId ? { projectId } : {}) });
      if (assets.length > 0) {
        avgBreakEvenRatio =
          assets.reduce((acc, a) => acc + a.breakEvenRatio, 0) / assets.length;
      }
      stats = { ...liveStats, avgBreakEvenRatio: Number(avgBreakEvenRatio.toFixed(3)), source: "daemon" };
    } else {
      const cfg = loadRsionConfig(ctx.rsionHome);
      const offline = withReadOnlyStore(ctx.rsionHome, (store) => {
        const s = store.getStats({
          projectId,
          windowDays: days,
          dailyCapUsd: cfg.budget.dailyUsdCap,
          monthlyCapUsd: cfg.budget.monthlyUsdCap
        });
        const assets = store.listAssets({ projectId, includeMuted: true, limit: 5000 });
        const avgBe =
          assets.length > 0
            ? assets.reduce((acc, a) => acc + a.breakEvenRatio, 0) / assets.length
            : 0;
        return { ...s, avgBreakEvenRatio: Number(avgBe.toFixed(3)), source: "readonly_sqlite" };
      });
      if (!offline) {
        stats = {
          totalSessions: 0,
          repeatPitfallBlocks: 0,
          rescuesDelivered: 0,
          crossAgentTransfers: 0,
          tokensSaved: 0,
          cloudSpendUsd: 0,
          netTokenRoi: 0,
          dailySpendUsd: 0,
          monthlySpendUsd: 0,
          dailyCapUsd: cfg.budget.dailyUsdCap,
          monthlyCapUsd: cfg.budget.monthlyUsdCap,
          avgBreakEvenRatio: 0,
          assetsByStatus: {},
          source: "uninitialized"
        };
      } else {
        stats = offline;
      }
    }

    if (asJson) {
      ctx.json(stats);
    } else {
      ctx.out(`RSION Stats (last ${days}d${projectId ? `, project=${projectId}` : ""}):`);
      ctx.out(`  Sessions:             ${stats["totalSessions"]}`);
      ctx.out(`  Pitfall Blocks:       ${stats["repeatPitfallBlocks"]}`);
      ctx.out(`  Rescues Delivered:    ${stats["rescuesDelivered"]}`);
      ctx.out(`  Cross-Agent Hits:     ${stats["crossAgentTransfers"]}`);
      ctx.out(`  Tokens Saved:         ${stats["tokensSaved"]}`);
      ctx.out(`  Net Token ROI:        ${Number(stats["netTokenRoi"] ?? 0).toFixed(2)}x`);
      ctx.out(`  Avg Break-Even Ratio: ${Number(stats["avgBreakEvenRatio"] ?? 0).toFixed(2)}`);
      ctx.out(
        `  Cloud Spend (USD):    today=$${Number(stats["dailySpendUsd"] ?? 0).toFixed(4)}/$${Number(stats["dailyCapUsd"] ?? 1).toFixed(2)} | month=$${Number(stats["monthlySpendUsd"] ?? 0).toFixed(4)}/$${Number(stats["monthlyCapUsd"] ?? 15).toFixed(2)}`
      );
      ctx.out(`  Assets by Status:     ${JSON.stringify(stats["assetsByStatus"] ?? {})}`);
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function runListCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const projectId = getStringFlag(args.flags, "project");
  const type = getStringFlag(args.flags, "type") as AssetType | undefined;
  const status = getStringFlag(args.flags, "status") as AssetStatus | undefined;
  const q = getStringFlag(args.flags, "q");
  const asJson = getBoolFlag(args.flags, "json");

  const probe = await probeMatchingDaemon(ctx, 400);
  const client = createCliClient(ctx);
  try {
    let assets: DualLayerAsset[] = [];

    if (probe.alive) {
      const res = await client.listAssets({
        ...(projectId ? { projectId } : {}),
        ...(type ? { type } : {}),
        ...(status ? { status } : {}),
        ...(q ? { q } : {})
      });
      assets = res.assets;
    } else {
      assets =
        withReadOnlyStore(ctx.rsionHome, (store) => {
          const all = store.listAssets({
            projectId,
            assetType: type,
            status,
            includeMuted: true,
            limit: 500
          });
          if (!q) return all;
          const needle = q.toLowerCase();
          return all.filter((a) => JSON.stringify(a).toLowerCase().includes(needle));
        }) ?? [];
    }

    if (asJson) {
      ctx.json({ assets });
    } else if (assets.length === 0) {
      ctx.out("No RSION assets found.");
    } else {
      for (const a of assets) {
        ctx.out(formatAssetTableRow(a));
      }
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function runInspectCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const idOrSlug = args.positionals[1];
  if (!idOrSlug) {
    ctx.err("Usage: rsion inspect <asset-id-or-slug> [--revisions] [--json]");
    return 1;
  }
  const includeRevisions = getBoolFlag(args.flags, "revisions");
  const projectId = getStringFlag(args.flags, "project");
  const asJson = getBoolFlag(args.flags, "json");

  const probe = await probeMatchingDaemon(ctx, 400);
  const client = createCliClient(ctx);
  try {
    let result: { asset: DualLayerAsset; revisions?: unknown[] } | null = null;

    if (probe.alive) {
      try {
        result = await client.getAsset(idOrSlug, { revisions: includeRevisions });
      } catch (err) {
        if (err instanceof RsionHttpError && err.statusCode === 404) {
          ctx.err(`Asset not found: ${idOrSlug}`);
          return 2;
        }
        throw err;
      }
    } else {
      result = withReadOnlyStore(ctx.rsionHome, (store) => {
        const asset = findAssetOffline(store, idOrSlug, projectId);
        if (!asset) return null;
        return {
          asset,
          ...(includeRevisions ? { revisions: store.getRevisions(asset.assetId) } : {})
        };
      });
    }

    if (!result) {
      ctx.err(`Asset not found: ${idOrSlug}`);
      return 2;
    }

    if (asJson) {
      ctx.json(result);
    } else {
      const a = result.asset;
      ctx.out(`Asset:       ${a.assetId} (${a.slug})`);
      ctx.out(`Project:     ${a.projectId}`);
      ctx.out(`Type/Status: ${a.assetType} / ${a.status} (v${a.version}, conf=${a.confidence.toFixed(2)})`);
      ctx.out(`Niche:       ${a.nicheBucket} | pinned=${a.pinned} | muted=${a.muted}`);
      ctx.out(`PolicyKey:   ${a.policyKey.authContext} / ${a.policyKey.sensitivityTier}`);
      ctx.out(`PortableCore:\n${JSON.stringify(a.portableCore, null, 2)}`);
      if (Object.keys(a.hostOverlays).length > 0) {
        ctx.out(`HostOverlays:\n${JSON.stringify(a.hostOverlays, null, 2)}`);
      }
      if (result.revisions) {
        ctx.out(`Revisions (${result.revisions.length}):\n${JSON.stringify(result.revisions, null, 2)}`);
      }
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function runDiffCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const idOrSlug = args.positionals[1];
  if (!idOrSlug) {
    ctx.err("Usage: rsion diff <asset-id-or-slug> [--from <v1>] [--to <v2>] [--json]");
    return 1;
  }
  const fromVer = getNumberFlag(args.flags, "from");
  const toVer = getNumberFlag(args.flags, "to");
  const projectId = getStringFlag(args.flags, "project");
  const asJson = getBoolFlag(args.flags, "json");

  const probe = await probeMatchingDaemon(ctx, 400);
  let diffPayload: Record<string, unknown> | null = null;

  if (probe.alive) {
    const qsParts: string[] = [];
    if (fromVer !== undefined) qsParts.push(`from=${fromVer}`);
    if (toVer !== undefined) qsParts.push(`to=${toVer}`);
    if (projectId) qsParts.push(`projectId=${encodeURIComponent(projectId)}`);
    const qs = qsParts.length > 0 ? `?${qsParts.join("&")}` : "";
    const token = ctx.authToken ?? readAuthToken(ctx.rsionHome, ctx.env);
    const res = await fetchJsonWithAuth(
      probe.baseUrl,
      `/v1/assets/${encodeURIComponent(idOrSlug)}/diff${qs}`,
      token
    );
    if (res.statusCode === 404) {
      ctx.err(`Asset or revision not found: ${idOrSlug}`);
      return 2;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      ctx.err(`Diff failed (HTTP ${res.statusCode}): ${JSON.stringify(res.body)}`);
      return 1;
    }
    diffPayload = res.body;
  } else {
    diffPayload = withReadOnlyStore(ctx.rsionHome, (store) => {
      const asset = findAssetOffline(store, idOrSlug, projectId);
      if (!asset) return null;
      const revs = store.getRevisions(asset.assetId);
      const resolvedTo = toVer ?? asset.version;
      const resolvedFrom = fromVer ?? Math.max(1, resolvedTo - 1);
      const fromRev = revs.find((r) => r.version === resolvedFrom);
      const toRev = revs.find((r) => r.version === resolvedTo);
      if (!fromRev || !toRev) return null;
      return {
        assetId: asset.assetId,
        slug: asset.slug,
        fromVersion: resolvedFrom,
        toVersion: resolvedTo,
        fromSnapshot: fromRev.fullSnapshot,
        toSnapshot: toRev.fullSnapshot,
        changeReason: toRev.changeReason,
        diff: toRev.diff
      };
    });
  }

  if (!diffPayload) {
    ctx.err(`Asset or revision not found: ${idOrSlug}`);
    return 2;
  }

  if (asJson) {
    ctx.json(diffPayload);
  } else {
    ctx.out(
      `Diff ${diffPayload["slug"]} (${diffPayload["assetId"]}): v${diffPayload["fromVersion"]} -> v${diffPayload["toVersion"]}`
    );
    ctx.out(`Reason: ${diffPayload["changeReason"]}`);
    ctx.out(JSON.stringify(diffPayload["diff"], null, 2));
  }
  return 0;
}

export async function runPinMuteCommand(
  kind: "pin" | "unpin" | "mute" | "unmute",
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const idOrSlug = args.positionals[1];
  if (!idOrSlug) {
    ctx.err(`Usage: rsion ${kind} <asset-id-or-slug> [--json]`);
    return 1;
  }
  const asJson = getBoolFlag(args.flags, "json");
  const client = createCliClient(ctx);
  try {
    const res =
      kind === "pin"
        ? await client.pinAsset(idOrSlug, true)
        : kind === "unpin"
          ? await client.pinAsset(idOrSlug, false)
          : kind === "mute"
            ? await client.muteAsset(idOrSlug, true)
            : await client.muteAsset(idOrSlug, false);

    if (asJson) {
      ctx.json(res);
    } else {
      ctx.out(
        `Updated ${res.asset.slug} (${res.asset.assetId}): pinned=${res.asset.pinned}, muted=${res.asset.muted}`
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof RsionHttpError && err.statusCode === 404) {
      ctx.err(`Asset not found: ${idOrSlug}`);
      return 2;
    }
    ctx.err(`Failed to ${kind} asset: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    client.close();
  }
}

export async function runRollbackCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const idOrSlug = args.positionals[1];
  const toFlag = getNumberFlag(args.flags, "to");
  const toPositional =
    args.positionals[2] && /^\d+$/.test(args.positionals[2])
      ? Number(args.positionals[2])
      : undefined;
  const targetVersion = toFlag ?? toPositional;
  const asJson = getBoolFlag(args.flags, "json");

  if (!idOrSlug || targetVersion === undefined || !Number.isInteger(targetVersion) || targetVersion < 1) {
    ctx.err("Usage: rsion rollback <asset-id-or-slug> --to <version> [--json]");
    return 1;
  }

  const client = createCliClient(ctx);
  try {
    const res = await client.rollbackAsset(idOrSlug, targetVersion);
    if (asJson) {
      ctx.json(res);
    } else {
      ctx.out(
        `Rolled back ${res.asset.slug} (${res.asset.assetId}) to snapshot v${targetVersion} -> now v${res.asset.version}`
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof RsionHttpError && err.statusCode === 404) {
      ctx.err(`Asset not found: ${idOrSlug}`);
      return 2;
    }
    ctx.err(`Rollback failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    client.close();
  }
}

export async function runPauseResumeCommand(
  action: "pause" | "resume",
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const projectId = getStringFlag(args.flags, "project");
  const asJson = getBoolFlag(args.flags, "json");
  const client = createCliClient(ctx);
  try {
    const res =
      action === "pause"
        ? await client.pause(projectId)
        : await client.resume(projectId);
    if (asJson) {
      ctx.json({ ...res, ...(projectId ? { projectId } : {}) });
    } else {
      ctx.out(
        `RSION ${action === "pause" ? "paused" : "resumed"}${projectId ? ` for ${projectId}` : " globally"}.`
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function runPurgeCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const projectId =
    getStringFlag(args.flags, "project") ??
    args.positionals[1] ??
    resolveProjectScope({ cwd: ctx.cwd, env: ctx.env }, { collectDriftAnchors: false }).projectId;
  const confirmed = getBoolFlag(args.flags, "yes", "y");
  const asJson = getBoolFlag(args.flags, "json");

  if (!confirmed) {
    ctx.err(`Refusing to purge "${projectId}" without --yes confirmation.`);
    return 1;
  }

  const probe = await probeMatchingDaemon(ctx, 400);
  const client = createCliClient(ctx);
  try {
    let res: { ok: boolean; purgedAssets: number; cleanedProjections: number };

    if (probe.alive) {
      res = await client.purgeProject(projectId);
    } else {
      const { dbPath } = getRsionPaths(ctx.rsionHome);
      res = withOfflineWriteLock(ctx.rsionHome, () => {
        const db = openDatabase(dbPath, { role: "worker", runMigrations: true });
        const store = new RsionStore(db, ctx.rsionHome);
        try {
          const proj = store.getProject(projectId);
          let cleanedProjections = 0;
          if (proj?.workspaceRoot) {
            const projector = new WorkspaceProjector(store);
            const pRes = projector.purgeProject(projectId, proj.workspaceRoot);
            if (pRes) {
              cleanedProjections =
                pRes.removedSkillDirs.length +
                (pRes.agentsMdFenceRemoved || pRes.agentsMdDeleted ? 1 : 0);
            }
          }
          const { purgedAssets } = store.purgeProject(projectId);
          return { ok: true, purgedAssets, cleanedProjections };
        } finally {
          store.close();
        }
      });
    }

    if (asJson) {
      ctx.json({ projectId, ...res });
    } else {
      ctx.out(
        `Purged project "${projectId}" (purgedAssets=${res.purgedAssets}, cleanedProjections=${res.cleanedProjections}).`
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function runReflectCommand(
  args: ParsedCliArgs,
  ctx: ResolvedCliContext
): Promise<number> {
  const sub = (args.positionals[1] ?? "flush").toLowerCase();
  if (sub !== "flush") {
    ctx.err(`Unknown reflect subcommand "${sub}". Expected: flush`);
    return 1;
  }
  const projectId = getStringFlag(args.flags, "project");
  const episodeId = getStringFlag(args.flags, "episode");
  const asJson = getBoolFlag(args.flags, "json");

  const client = createCliClient(ctx);
  try {
    const res = await client.flushReflection({
      ...(projectId ? { projectId } : {}),
      ...(episodeId ? { episodeId } : {})
    });
    if (asJson) {
      ctx.json(res);
    } else {
      ctx.out(`Reflection flush complete: processed=${res.processed} job(s).`);
    }
    return 0;
  } finally {
    client.close();
  }
}
