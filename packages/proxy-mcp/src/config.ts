import * as fs from "node:fs";
import * as path from "node:path";
import { resolveRsionHome } from "@rsion/sdk-ts";
import { McpGatewayConfigSchema, type McpGatewayConfig } from "./types.js";

export const DEFAULT_MCP_GATEWAY_FILENAME = "mcp-gateway.json";

export function resolveMcpGatewayConfigPath(
  configPath?: string,
  rsionHome?: string
): string {
  if (configPath && configPath.trim().length > 0) {
    return path.resolve(configPath.trim());
  }
  return path.join(resolveRsionHome(rsionHome), DEFAULT_MCP_GATEWAY_FILENAME);
}

/**
 * Loads and Zod-validates `~/.rsion/mcp-gateway.json` (or an explicit path).
 * Returns an empty default config when `requireExists === false` and the file does not exist.
 */
export function loadMcpGatewayConfig(options: {
  configPath?: string;
  rsionHome?: string;
  requireExists?: boolean;
} = {}): McpGatewayConfig {
  const filePath = resolveMcpGatewayConfigPath(options.configPath, options.rsionHome);
  if (!fs.existsSync(filePath)) {
    if (options.requireExists) {
      throw new Error(`MCP gateway config file not found: ${filePath}`);
    }
    return McpGatewayConfigSchema.parse({});
  }

  const rawText = fs.readFileSync(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in MCP gateway config "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return McpGatewayConfigSchema.parse(parsedJson);
}
