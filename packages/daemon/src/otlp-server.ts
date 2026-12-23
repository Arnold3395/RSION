import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseCodexOtlpLogs, parseCodexOtlpTraces } from "@rsion/adapter-codex";
import { resolvePolicyKey } from "@rsion/security";
import type { AsyncWriteBuffer, RsionStore } from "@rsion/storage";
import type { CanonicalEvent, RsionConfig } from "@rsion/uhal";
import { verifyBearerToken } from "./auth.js";

const MAX_OTLP_BODY_BYTES = 4 * 1024 * 1024;

function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        rejected = true;
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", (err) => {
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
  });
}

export interface OtlpReceiverHandle {
  readonly server: http.Server;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Dedicated loopback OTLP/HTTP receiver (`127.0.0.1:43180`, TECH_SPEC §10.4).
 * - Authenticates strictly with `~/.rsion/.otlp_token` (NEVER accepts master `.auth_token`!).
 * - Supports `POST /v1/logs` (primary Codex CLI telemetry) and `POST /v1/traces`.
 * - Enqueues parsed, redacted events into main-thread `AsyncWriteBuffer` (non-blocking!).
 */
export async function startOtlpReceiver(params: {
  port: number;
  otlpToken: string;
  store: RsionStore;
  writeBuffer: AsyncWriteBuffer;
  config: RsionConfig;
  defaultProjectId?: string;
}): Promise<OtlpReceiverHandle> {
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }

      if (!verifyBearerToken(req.headers["authorization"], params.otlpToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: valid OTLP ingest token required" }));
        return;
      }

      const urlPath = (req.url ?? "/").split("?")[0];
      if (urlPath !== "/v1/logs" && urlPath !== "/v1/traces") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(req, MAX_OTLP_BODY_BYTES);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Bad Request" }));
        return;
      }

      const parsed =
        urlPath === "/v1/logs" ? parseCodexOtlpLogs(body) : parseCodexOtlpTraces(body);

      // Group events by sessionId and enqueue into AsyncWriteBuffer (auto-upserting implicit sessions!)
      const eventsBySession = new Map<string, CanonicalEvent[]>();
      for (const ev of parsed.events) {
        const list = eventsBySession.get(ev.sessionId) ?? [];
        list.push(ev);
        eventsBySession.set(ev.sessionId, list);
      }

      const allSessions = new Set<string>([
        ...parsed.sessionIds,
        ...eventsBySession.keys(),
        ...parsed.usageMetrics.map((m) => m.sessionId)
      ]);

      for (const sessionId of allSessions) {
        const existingSession = params.store.getSession(sessionId);
        const projectId =
          existingSession?.projectId ?? params.defaultProjectId ?? "cluster:codex-otel";
        const policyKey =
          existingSession?.policyKey ??
          resolvePolicyKey({ projectId, hostId: "codex-cli" }, params.config);

        const { episode } = params.store.ensureImplicitSession({
          sessionId,
          projectId,
          hostId: "codex-cli",
          policyKey
        });

        const sessEvents = eventsBySession.get(sessionId);
        if (sessEvents && sessEvents.length > 0) {
          params.writeBuffer.enqueue({
            kind: "events",
            episodeId: episode.episodeId,
            projectId: episode.projectId,
            events: sessEvents
          });
        }

        // Accumulate real Codex OTel token & cache telemetry on the episode
        const metrics = parsed.usageMetrics.filter((m) => m.sessionId === sessionId);
        if (metrics.length > 0) {
          let rawTokens = 0;
          let cachedTokens = 0;
          for (const m of metrics) {
            rawTokens += m.inputTokens + m.outputTokens;
            cachedTokens += m.cachedTokens;
          }
          if (rawTokens > 0 || cachedTokens > 0) {
            try {
              params.store.updateEpisodeTokenMetrics(episode.episodeId, {
                rawTokens,
                cachedTokens
              });
            } catch {
              // Fail-open on transient SQLITE_BUSY during OTLP ingest
            }
          }
        }
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          partialSuccess: {},
          ingestedEvents: parsed.events.length,
          ingestedMetrics: parsed.usageMetrics.length
        })
      );
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
