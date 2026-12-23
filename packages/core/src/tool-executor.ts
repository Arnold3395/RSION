import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  assertPolicyKeyAllowed,
  redactText,
  validateScriptedToolExecution
} from "@rsion/security";
import type { RsionStore } from "@rsion/storage";
import type {
  PolicyKey,
  RsionConfig,
  ScriptedToolExecuteRequest,
  ScriptedToolExecuteResponse
} from "@rsion/uhal";

const execFileAsync = promisify(execFile);

export interface ExecuteScriptedToolOptions {
  readonly store: RsionStore;
  readonly assetId: string;
  readonly request: ScriptedToolExecuteRequest;
  /** Daemon-authoritative PolicyKey of the calling session. */
  readonly sessionPolicyKey: PolicyKey;
  readonly config: RsionConfig;
  readonly workspaceRoot?: string;
  readonly allowLoopbackHttp?: boolean;
}

/**
 * Safely executes a promoted `scripted_tool` asset (`POST /v1/tools/execute/:assetId` per TECH_SPEC §10.2).
 * Enforces:
 * 1. `status === "scripted_tool"` and `!muted`
 * 2. EvoPrivacy `assertPolicyKeyAllowed`
 * 3. `@rsion/security` `validateScriptedToolExecution` (allowlisted binaries, no shell interpreters,
 *    no inline eval flags, JSON Schema validation, Safety Constitution, `.rsionignore`)
 * 4. `child_process.execFile(..., { shell: false })` — zero shell injection!
 * 5. Mandatory `@rsion/security` output redaction.
 */
export async function executeScriptedTool(
  opts: ExecuteScriptedToolOptions
): Promise<ScriptedToolExecuteResponse> {
  const start = performance.now();
  const asset = opts.store.getAsset(opts.assetId);

  if (!asset) {
    return {
      ok: false,
      output: `ScriptedTool asset not found: ${opts.assetId}`,
      durationMs: Math.round(performance.now() - start)
    };
  }
  if (asset.muted || asset.status !== "scripted_tool") {
    return {
      ok: false,
      output: `Asset "${asset.slug}" is not an active scripted_tool (status=${asset.status}, muted=${asset.muted})`,
      durationMs: Math.round(performance.now() - start)
    };
  }
  if (!assertPolicyKeyAllowed(asset.policyKey, opts.sessionPolicyKey)) {
    return {
      ok: false,
      output: "EvoPrivacy PolicyKey denied execution of scripted_tool",
      durationMs: Math.round(performance.now() - start)
    };
  }
  if (asset.portableCore.kind !== "procedural_skill" || !asset.portableCore.scriptedToolSpec) {
    return {
      ok: false,
      output: `Asset "${asset.slug}" has no scriptedToolSpec`,
      durationMs: Math.round(performance.now() - start)
    };
  }

  const spec = asset.portableCore.scriptedToolSpec;
  const validation = validateScriptedToolExecution(spec, opts.request.args, {
    allowedBinaries: opts.config.security.allowedScriptedToolBinaries,
    workspaceRoot: opts.workspaceRoot,
    allowLoopbackHttp: opts.allowLoopbackHttp
  });

  if (!validation.valid) {
    return {
      ok: false,
      output: `ScriptedTool rejected (${validation.code}): ${validation.reason}`,
      durationMs: Math.round(performance.now() - start)
    };
  }

  if (validation.runnerType === "argv_command") {
    try {
      const { stdout, stderr } = await execFileAsync(validation.binary, [...validation.args], {
        cwd: opts.workspaceRoot,
        shell: false,
        timeout: validation.timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      });
      const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
      return {
        ok: true,
        output: redactText(combined),
        exitCode: 0,
        durationMs: Math.round(performance.now() - start)
      };
    } catch (err) {
      const e = err as Error & { code?: number | string; stdout?: string; stderr?: string };
      const exitCode = typeof e.code === "number" ? e.code : 1;
      const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
      return {
        ok: false,
        output: redactText(combined),
        exitCode,
        durationMs: Math.round(performance.now() - start)
      };
    }
  }

  // http_template runner
  try {
    const res = await fetch(validation.url, {
      method: validation.method,
      headers: { ...validation.headers },
      signal: AbortSignal.timeout(validation.timeoutMs)
    });
    const text = await res.text();
    return {
      ok: res.ok,
      output: redactText(text.slice(0, 64 * 1024)),
      exitCode: res.ok ? 0 : res.status,
      durationMs: Math.round(performance.now() - start)
    };
  } catch (err) {
    return {
      ok: false,
      output: redactText(err instanceof Error ? err.message : String(err)),
      durationMs: Math.round(performance.now() - start)
    };
  }
}
