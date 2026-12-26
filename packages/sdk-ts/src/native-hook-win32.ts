import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const CSC_CANDIDATES = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"
];

export const NATIVE_WINDOWS_HOOK_CS_SOURCE = `using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

internal static class RsionNativeHook {
  private static int ResolveTimeoutMs(string eventName) {
    string envTimeout = Environment.GetEnvironmentVariable("RSION_HOOK_TIMEOUT_MS");
    int parsed;
    if (!string.IsNullOrEmpty(envTimeout) && int.TryParse(envTimeout.Trim(), out parsed) && parsed >= 10 && parsed <= 30000) {
      return parsed;
    }
    if (eventName == "PreToolUse") return 45;
    if (eventName == "SessionStart" || eventName == "UserPromptSubmit" || eventName == "PreCompact" || eventName == "PostCompact") return 150;
    return 100;
  }

  private static string ResolveRsionHome() {
    string envHome = Environment.GetEnvironmentVariable("RSION_HOME");
    if (!string.IsNullOrEmpty(envHome) && envHome.Trim().Length > 0) {
      return Path.GetFullPath(envHome.Trim());
    }
    return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".rsion");
  }

  private static int DiscoverPort(string rsionHome) {
    try {
      string pidFile = Path.Combine(rsionHome, "rsiond.pid");
      if (File.Exists(pidFile)) {
        string raw = File.ReadAllText(pidFile, Encoding.UTF8);
        Match m = Regex.Match(raw, "\\"port\\"\\\\s*:\\\\s*(\\\\d+)");
        int port;
        if (m.Success && int.TryParse(m.Groups[1].Value, out port) && port > 0 && port <= 65535) {
          return port;
        }
      }
    } catch {}
    string envPort = Environment.GetEnvironmentVariable("RSION_DAEMON_PORT");
    int pEnv;
    if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort.Trim(), out pEnv) && pEnv > 0 && pEnv <= 65535) {
      return pEnv;
    }
    return 19421;
  }

  private static string LoadToken(string rsionHome) {
    try {
      string tokenPath = Path.Combine(rsionHome, ".auth_token");
      if (File.Exists(tokenPath)) {
        return File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
      }
    } catch {}
    return "";
  }

  private static byte[] ReadStdinBytes() {
    try {
      if (!Console.IsInputRedirected) {
        return Encoding.UTF8.GetBytes("{}");
      }
      using (Stream input = Console.OpenStandardInput())
      using (MemoryStream ms = new MemoryStream()) {
        byte[] buf = new byte[4096];
        int read;
        while ((read = input.Read(buf, 0, buf.Length)) > 0) {
          ms.Write(buf, 0, read);
        }
        byte[] data = ms.ToArray();
        if (data.Length == 0) return Encoding.UTF8.GetBytes("{}");
        return data;
      }
    } catch {
      return Encoding.UTF8.GetBytes("{}");
    }
  }

  private static string DecodeChunked(byte[] body, int offset) {
    StringBuilder sb = new StringBuilder();
    int pos = offset;
    while (pos < body.Length) {
      int crlf = -1;
      for (int i = pos; i + 1 < body.Length; i++) {
        if (body[i] == 13 && body[i + 1] == 10) { crlf = i; break; }
      }
      if (crlf < 0) break;
      string sizeHex = Encoding.ASCII.GetString(body, pos, crlf - pos).Split(';')[0].Trim();
      int chunkLen;
      if (!int.TryParse(sizeHex, System.Globalization.NumberStyles.HexNumber, null, out chunkLen) || chunkLen <= 0) break;
      int start = crlf + 2;
      int avail = Math.Min(chunkLen, body.Length - start);
      if (avail > 0) sb.Append(Encoding.UTF8.GetString(body, start, avail));
      pos = start + chunkLen + 2;
    }
    return sb.ToString();
  }

  public static int Main(string[] args) {
    string output = "{}";
    try {
      string host = args.Length > 0 && args[0] == "codex" ? "codex" : "claude";
      string evt = args.Length > 1 && !string.IsNullOrEmpty(args[1]) ? args[1] : "SessionStart";
      string rsionHome = ResolveRsionHome();
      int port = DiscoverPort(rsionHome);
      string token = LoadToken(rsionHome);
      int timeoutMs = ResolveTimeoutMs(evt);
      byte[] bodyBytes = ReadStdinBytes();

      string path = "/v1/hooks/" + Uri.EscapeDataString(host) + "/" + Uri.EscapeDataString(evt);
      StringBuilder req = new StringBuilder();
      req.Append("POST ").Append(path).Append(" HTTP/1.1\\r\\n");
      req.Append("Host: 127.0.0.1:").Append(port).Append("\\r\\n");
      req.Append("Content-Type: application/json\\r\\n");
      req.Append("Accept: application/json\\r\\n");
      req.Append("Connection: close\\r\\n");
      req.Append("Content-Length: ").Append(bodyBytes.Length).Append("\\r\\n");
      if (!string.IsNullOrEmpty(token)) {
        req.Append("Authorization: Bearer ").Append(token).Append("\\r\\n");
      }
      req.Append("\\r\\n");
      byte[] headBytes = Encoding.ASCII.GetBytes(req.ToString());

      using (TcpClient client = new TcpClient()) {
        client.NoDelay = true;
        client.SendTimeout = timeoutMs;
        client.ReceiveTimeout = timeoutMs;
        IAsyncResult ar = client.BeginConnect("127.0.0.1", port, null, null);
        if (!ar.AsyncWaitHandle.WaitOne(timeoutMs, false)) {
          Console.WriteLine("{}");
          return 0;
        }
        client.EndConnect(ar);
        using (NetworkStream ns = client.GetStream()) {
          ns.ReadTimeout = timeoutMs;
          ns.WriteTimeout = timeoutMs;
          ns.Write(headBytes, 0, headBytes.Length);
          ns.Write(bodyBytes, 0, bodyBytes.Length);
          ns.Flush();

          using (MemoryStream ms = new MemoryStream()) {
            byte[] buf = new byte[4096];
            int r;
            try {
              while ((r = ns.Read(buf, 0, buf.Length)) > 0) {
                ms.Write(buf, 0, r);
              }
            } catch {}
            byte[] resp = ms.ToArray();
            int headerEnd = -1;
            for (int i = 0; i + 3 < resp.Length; i++) {
              if (resp[i] == 13 && resp[i + 1] == 10 && resp[i + 2] == 13 && resp[i + 3] == 10) {
                headerEnd = i + 4;
                break;
              }
            }
            if (headerEnd > 0) {
              string hdr = Encoding.ASCII.GetString(resp, 0, headerEnd);
              string firstLine = hdr.Split(new[] { "\\r\\n" }, StringSplitOptions.None)[0];
              string[] parts = firstLine.Split(' ');
              int code;
              if (parts.Length >= 2 && int.TryParse(parts[1], out code) && code >= 200 && code < 300) {
                bool isChunked = hdr.IndexOf("Transfer-Encoding: chunked", StringComparison.OrdinalIgnoreCase) >= 0;
                string bodyText = isChunked
                  ? DecodeChunked(resp, headerEnd).Trim()
                  : Encoding.UTF8.GetString(resp, headerEnd, resp.Length - headerEnd).Trim();
                if (!string.IsNullOrEmpty(bodyText)) output = bodyText;
              }
            }
          }
        }
      }
    } catch {
      output = "{}";
    }
    Console.WriteLine(output);
    return 0;
  }
}
`;

export interface EnsureNativeHookResult {
  readonly available: boolean;
  readonly compiled: boolean;
  readonly exePath?: string;
  readonly cscPath?: string;
  readonly reason?: string;
}

export function findWindowsCscPath(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return undefined;
  for (const p of CSC_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export function resolveNativeWindowsHookBinary(
  rsionHome: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== "win32") return undefined;
  const exePath = path.join(rsionHome, "bin", "rsion-hook.exe");
  return fs.existsSync(exePath) ? exePath : undefined;
}

export function ensureNativeWindowsHookBinary(
  rsionHome: string,
  platform: NodeJS.Platform = process.platform
): EnsureNativeHookResult {
  if (platform !== "win32") {
    return { available: false, compiled: false, reason: "non_win32" };
  }
  const cscPath = findWindowsCscPath(platform);
  const binDir = path.join(rsionHome, "bin");
  const exePath = path.join(binDir, "rsion-hook.exe");
  const csPath = path.join(binDir, "rsion-hook.cs");
  const shaPath = path.join(binDir, "rsion-hook.sha256");

  const expectedHash = createHash("sha256").update(NATIVE_WINDOWS_HOOK_CS_SOURCE, "utf8").digest("hex");
  try {
    if (fs.existsSync(exePath) && fs.existsSync(shaPath)) {
      const existingHash = fs.readFileSync(shaPath, "utf8").trim();
      if (existingHash === expectedHash) {
        return { available: true, compiled: false, exePath, cscPath };
      }
    }
  } catch {
    // rebuild below
  }

  if (!cscPath) {
    return { available: false, compiled: false, reason: "csc_not_found" };
  }

  try {
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(csPath, NATIVE_WINDOWS_HOOK_CS_SOURCE, "utf8");
    const tmpExe = `${exePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp.exe`;
    execFileSync(
      cscPath,
      ["/nologo", "/optimize+", "/target:exe", `/out:${tmpExe}`, csPath],
      { stdio: "pipe", windowsHide: true, timeout: 20_000 }
    );
    fs.renameSync(tmpExe, exePath);
    fs.writeFileSync(shaPath, `${expectedHash}\n`, "utf8");
    return { available: true, compiled: true, exePath, cscPath };
  } catch (err) {
    return {
      available: false,
      compiled: false,
      cscPath,
      reason: err instanceof Error ? err.message : String(err)
    };
  }
}
