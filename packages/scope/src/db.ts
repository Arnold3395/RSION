import { sha256Hex } from "@rsion/uhal";

export interface DbMetaInput {
  dsn?: string;
  dialect?: string;
  host?: string;
  port?: number | string;
  database?: string;
  schema?: string;
  schemaHash?: string;
  /** Accepted solely so raw config objects have credentials strictly stripped and never hashed or returned. */
  user?: string;
  username?: string;
  password?: string;
}

export type DbDsnOrMetaInput = string | DbMetaInput;

export interface SanitizedDbScope {
  dialect: string;
  host: string;
  database: string;
  schema: string;
  projectId: string;
  subScope?: string;
  schemaHash?: string;
}

const DIALECT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  postgresql: "postgres",
  postgres: "postgres",
  pg: "postgres",
  psql: "postgres",
  mysql: "mysql",
  mysql2: "mysql",
  mariadb: "mariadb",
  mongodb: "mongodb",
  "mongodb+srv": "mongodb",
  mongo: "mongodb",
  redis: "redis",
  rediss: "redis",
  mssql: "mssql",
  sqlserver: "mssql",
  tds: "mssql",
  sqlite: "sqlite",
  sqlite3: "sqlite",
  "sqlite+aiosqlite": "sqlite",
  clickhouse: "clickhouse",
  cockroachdb: "cockroachdb",
  oracle: "oracle",
  snowflake: "snowflake",
  bigquery: "bigquery"
});

const DEFAULT_DB_PORTS: Readonly<Record<string, string>> = Object.freeze({
  postgres: "5432",
  mysql: "3306",
  mariadb: "3306",
  mongodb: "27017",
  redis: "6379",
  mssql: "1433",
  cockroachdb: "26257",
  clickhouse: "8123",
  oracle: "1521"
});

const CREDENTIAL_QUERY_KEYS = new Set([
  "user",
  "username",
  "uid",
  "password",
  "passwd",
  "pass",
  "pwd",
  "secret",
  "token",
  "access_token",
  "auth",
  "apikey",
  "api_key",
  "key"
]);

function normalizeDialect(raw?: string): string {
  if (!raw) return "";
  // Strip SQLAlchemy driver suffix like `postgresql+psycopg2` -> `postgresql`
  const base = raw.trim().toLowerCase().split("+")[0] ?? "";
  const full = raw.trim().toLowerCase();
  return DIALECT_ALIASES[full] ?? DIALECT_ALIASES[base] ?? base;
}

function normalizeHostAndPort(rawHost: string, dialect: string, explicitPort?: string): string {
  let host = rawHost.trim();
  if (!host) return "";

  // Defense-in-depth: strip any embedded `user:pass@` accidentally passed in host
  const lastAt = host.lastIndexOf("@");
  if (lastAt >= 0) {
    host = host.slice(lastAt + 1);
  }

  // Handle SQL Server `host,port` format
  let port = explicitPort?.trim() ?? "";
  if (!port && host.includes(",") && !host.includes(":")) {
    const commaIdx = host.lastIndexOf(",");
    const maybePort = host.slice(commaIdx + 1).trim();
    if (/^\d+$/.test(maybePort)) {
      host = host.slice(0, commaIdx).trim();
      port = maybePort;
    }
  }

  // Handle host:port (ignoring IPv6 brackets without port)
  if (!host.includes(",")) {
    const colonIdx = host.lastIndexOf(":");
    if (colonIdx > 0 && !host.endsWith("]")) {
      const maybePort = host.slice(colonIdx + 1).trim();
      if (/^\d+$/.test(maybePort)) {
        host = host.slice(0, colonIdx).trim();
        if (!port) port = maybePort;
      }
    }
  }

  host = host.toLowerCase();
  const defaultPort = DEFAULT_DB_PORTS[dialect];
  if (port && port !== defaultPort) {
    return `${host}:${port}`;
  }
  return host;
}

function parseQueryParams(rawQuery: string): Map<string, string> {
  const params = new Map<string, string>();
  if (!rawQuery) return params;
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
    try {
      const k = decodeURIComponent(rawKey).trim().toLowerCase();
      const v = decodeURIComponent(rawVal).trim();
      if (k) params.set(k, v);
    } catch {
      const k = rawKey.trim().toLowerCase();
      if (k) params.set(k, rawVal.trim());
    }
  }
  return params;
}

function extractSchemaFromOptions(optionsVal: string): string | undefined {
  const m = /search_path\s*=\s*["']?([a-zA-Z0-9_$-]+)["']?/i.exec(optionsVal);
  return m?.[1]?.trim();
}

interface ParsedDsnParts {
  dialect: string;
  host: string;
  port: string;
  database: string;
  schema: string;
  safeQueryParams: Array<[string, string]>;
}

/**
 * Parses URI, libpq key=value, and ADO.NET semicolon DSN strings while strictly discarding
 * all usernames, passwords, tokens, and secrets.
 */
function parseRawDsn(dsn: string): ParsedDsnParts | null {
  const trimmed = dsn.trim();
  if (!trimmed) return null;

  // 1. SQLite file shorthand: `sqlite:///path/to/db.sqlite` or `file:./dev.db`
  const sqliteMatch = /^(sqlite3?|file):(\/\/\/?|\.)?(.*)$/i.exec(trimmed);
  if (sqliteMatch) {
    const scheme = (sqliteMatch[1] ?? "").toLowerCase();
    const rest = trimmed.slice(scheme.length + 1);
    const [pathPart, queryPart = ""] = rest.split("?");
    const cleanDb = (pathPart ?? "")
      .replace(/^\/\//, "")
      .replace(/^\/([A-Za-z]:[\\/])/, "$1")
      .replace(/\\/g, "/")
      .trim()
      .toLowerCase();
    const qParams = parseQueryParams(queryPart);
    const safeQueryParams: Array<[string, string]> = [];
    for (const [k, v] of qParams) {
      if (!CREDENTIAL_QUERY_KEYS.has(k)) safeQueryParams.push([k, v]);
    }
    if (cleanDb) {
      return {
        dialect: "sqlite",
        host: "local",
        port: "",
        database: cleanDb,
        schema: (qParams.get("schema") ?? "").toLowerCase(),
        safeQueryParams
      };
    }
  }

  // 2. URI DSN: `<scheme>://[user[:pass]@]host[:port][/db][?query]`
  const uriMatch = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(trimmed);
  if (uriMatch && uriMatch[1] && uriMatch[2]) {
    const dialect = normalizeDialect(uriMatch[1]);
    const rest = uriMatch[2];

    // Strip fragment first
    const noHash = rest.split("#")[0] ?? "";
    const qIdx = noHash.indexOf("?");
    const beforeQuery = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const rawQuery = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";

    const slashIdx = beforeQuery.indexOf("/");
    const rawAuthority = slashIdx >= 0 ? beforeQuery.slice(0, slashIdx) : beforeQuery;
    const rawPath = slashIdx >= 0 ? beforeQuery.slice(slashIdx + 1) : "";

    // Strictly discard userinfo (everything up to the LAST `@`)
    const lastAt = rawAuthority.lastIndexOf("@");
    const hostSegment = lastAt >= 0 ? rawAuthority.slice(lastAt + 1) : rawAuthority;

    // For multi-host MongoDB URIs (`host1:27017,host2:27017`), sort hosts deterministically
    let host = "";
    let port = "";
    if (hostSegment.includes(",")) {
      const hosts = hostSegment
        .split(",")
        .map((h) => normalizeHostAndPort(h, dialect))
        .filter(Boolean)
        .sort();
      host = hosts.join(",");
    } else {
      const colonIdx = hostSegment.lastIndexOf(":");
      if (colonIdx > 0 && !hostSegment.endsWith("]") && /^\d+$/.test(hostSegment.slice(colonIdx + 1))) {
        host = hostSegment.slice(0, colonIdx).trim().toLowerCase();
        port = hostSegment.slice(colonIdx + 1).trim();
      } else {
        host = hostSegment.trim().toLowerCase();
      }
    }

    let database = "";
    try {
      database = decodeURIComponent(rawPath).replace(/^\/+|\/+$/g, "").trim().toLowerCase();
    } catch {
      database = rawPath.replace(/^\/+|\/+$/g, "").trim().toLowerCase();
    }

    const qParams = parseQueryParams(rawQuery);
    const schema = (
      qParams.get("schema") ??
      qParams.get("currentschema") ??
      qParams.get("search_path") ??
      (qParams.get("options") ? extractSchemaFromOptions(qParams.get("options")!) : undefined) ??
      ""
    )
      .trim()
      .toLowerCase();

    const safeQueryParams: Array<[string, string]> = [];
    for (const [k, v] of qParams) {
      if (!CREDENTIAL_QUERY_KEYS.has(k)) {
        safeQueryParams.push([k, v]);
      }
    }

    return {
      dialect,
      host,
      port,
      database,
      schema,
      safeQueryParams
    };
  }

  // 3. ADO.NET semicolon-delimited or libpq space-delimited key=value DSN
  const isSemicolonKv = trimmed.includes(";") && trimmed.includes("=");
  const isSpaceKv = !isSemicolonKv && /\b(?:host|server|dbname|database)\s*=/i.test(trimmed);

  if (isSemicolonKv || isSpaceKv) {
    const kv = new Map<string, string>();
    if (isSemicolonKv) {
      for (const pair of trimmed.split(";")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx < 0) continue;
        const k = pair.slice(0, eqIdx).trim().toLowerCase();
        const v = pair.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, "");
        if (k) kv.set(k, v);
      }
    } else {
      const kvRe = /([a-zA-Z0-9_]+)\s*=\s*(?:'([^']*)'|"([^"]*)"|(\S+))/g;
      let match: RegExpExecArray | null;
      while ((match = kvRe.exec(trimmed)) !== null) {
        const k = (match[1] ?? "").toLowerCase();
        const v = match[2] ?? match[3] ?? match[4] ?? "";
        if (k) kv.set(k, v);
      }
    }

    const dialect = normalizeDialect(
      kv.get("dialect") ??
        kv.get("driver") ??
        (kv.has("server") || kv.has("data source") || kv.has("initial catalog") ? "mssql" : "postgres")
    );
    const rawHost = kv.get("host") ?? kv.get("server") ?? kv.get("data source") ?? "";
    const port = kv.get("port") ?? "";
    const database = (
      kv.get("dbname") ??
      kv.get("database") ??
      kv.get("initial catalog") ??
      ""
    )
      .trim()
      .toLowerCase();
    const schema = (
      kv.get("schema") ??
      kv.get("currentschema") ??
      kv.get("search_path") ??
      (kv.get("options") ? extractSchemaFromOptions(kv.get("options")!) : undefined) ??
      ""
    )
      .trim()
      .toLowerCase();

    if (rawHost || database || schema) {
      return {
        dialect,
        host: rawHost,
        port,
        database,
        schema,
        safeQueryParams: []
      };
    }
  }

  return null;
}

/**
 * Strips ALL credentials (username, password, tokens, secret query parameters) from a DB DSN string
 * and returns a safe, human-readable sanitized representation.
 */
export function stripDsnCredentials(rawDsn: string): string {
  const parsed = parseRawDsn(rawDsn);
  if (!parsed) {
    // Defense-in-depth fallback for unrecognized strings containing `://user:pass@`
    return rawDsn.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
  }

  const dialect = parsed.dialect || "db";
  if (dialect === "sqlite") {
    const queryEntries = parsed.safeQueryParams.map(
      ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
    );
    const queryPart = queryEntries.length > 0 ? `?${queryEntries.join("&")}` : "";
    const prefix = parsed.database.startsWith("/") ? "sqlite://" : "sqlite:///";
    return `${prefix}${parsed.database}${queryPart}`;
  }
  const hostPort = normalizeHostAndPort(parsed.host, dialect, parsed.port);
  const pathPart = parsed.database ? `/${parsed.database}` : "";
  const queryEntries = parsed.safeQueryParams.map(
    ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
  );
  if (parsed.schema && !parsed.safeQueryParams.some(([k]) => k === "schema" || k === "currentschema")) {
    queryEntries.push(`schema=${encodeURIComponent(parsed.schema)}`);
  }
  const queryPart = queryEntries.length > 0 ? `?${queryEntries.join("&")}` : "";
  return `${dialect}://${hostPort}${pathPart}${queryPart}`;
}

/**
 * Resolves a DB DSN string or metadata object into a strictly credential-stripped `db_schema`
 * ProjectScope fingerprint: `db:<sha256("${dialect}|${host}|${database}|${schema}").slice(0, 16)>`.
 */
export function resolveDbSchemaScope(input: DbDsnOrMetaInput): SanitizedDbScope | null {
  if (typeof input === "string") {
    const parsed = parseRawDsn(input);
    if (!parsed) return null;
    const dialect = parsed.dialect;
    const host = normalizeHostAndPort(parsed.host, dialect, parsed.port);
    const database = parsed.database;
    const schema = parsed.schema;
    if (!dialect && !host && !database && !schema) return null;

    const fingerprint = sha256Hex(`${dialect}|${host}|${database}|${schema}`).slice(0, 16);
    return {
      dialect,
      host,
      database,
      schema,
      projectId: `db:${fingerprint}`,
      ...(schema ? { subScope: schema } : {})
    };
  }

  // Object form: may include `dsn`, or a full DSN accidentally placed in `host`
  const embeddedDsn =
    input.dsn?.trim() ||
    (input.host && (input.host.includes("://") || /\b(?:password|pwd|dbname)\s*=/i.test(input.host))
      ? input.host.trim()
      : undefined);

  const parsedDsn = embeddedDsn ? parseRawDsn(embeddedDsn) : null;

  const dialect = normalizeDialect(input.dialect ?? parsedDsn?.dialect);
  const rawHost =
    embeddedDsn && input.host && input.host.trim() === embeddedDsn
      ? (parsedDsn?.host ?? "")
      : (input.host ?? parsedDsn?.host ?? "");
  const explicitPort =
    input.port !== undefined && input.port !== ""
      ? String(input.port)
      : parsedDsn?.port;
  const host = normalizeHostAndPort(rawHost, dialect, explicitPort);
  const database = (input.database ?? parsedDsn?.database ?? "").trim().toLowerCase();
  const schema = (input.schema ?? parsedDsn?.schema ?? "").trim().toLowerCase();

  if (!dialect && !host && !database && !schema) {
    return null;
  }

  const fingerprint = sha256Hex(`${dialect}|${host}|${database}|${schema}`).slice(0, 16);
  const schemaHash = input.schemaHash?.trim() || undefined;

  return {
    dialect,
    host,
    database,
    schema,
    projectId: `db:${fingerprint}`,
    ...(schema ? { subScope: schema } : {}),
    ...(schemaHash ? { schemaHash } : {})
  };
}
