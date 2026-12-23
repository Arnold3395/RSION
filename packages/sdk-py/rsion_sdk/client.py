"""Zero-dependency stdlib HTTP/IPC client for RSION `rsiond` (TECH_SPEC §10.2 & §11.7)."""

from __future__ import annotations

import json
import os
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_DAEMON_PORT = 19421
DEFAULT_FASTPATH_TIMEOUT_MS = 45
DEFAULT_CONTROL_TIMEOUT_MS = 10_000

DEFAULT_SDK_PY_CAPABILITY: dict[str, Any] = {
    "hostId": "sdk-py",
    "level": "L4_SUBSTRATE",
    "surfaces": {
        "observation": ["sdk_middleware"],
        "injection": ["session_prefix", "turn_suffix", "tool_pre_hint", "tool_post_rescue"],
        "interception": ["pre_action_block", "pre_action_warn", "observation_transform"],
        "toolRegistration": ["prompt_only"],
        "verifiers": ["cli_exit_git", "mcp_api_sql", "browser_dom_gui", "user_steering_rubric"],
    },
    "tokenBudget": {
        "l0MaxTokens": 800,
        "l1MaxTokens": 1200,
        "l2MaxTokens": 200,
    },
}

_SHELL_TOOLS = {
    "bash",
    "powershell",
    "pwsh",
    "sh",
    "zsh",
    "cmd",
    "shell",
    "shell_exec",
    "run_command",
    "execute_command",
    "exec_command",
    "terminal",
}
_FILE_READ_TOOLS = {
    "read",
    "read_file",
    "view_file",
    "grep",
    "grep_search",
    "find",
    "glob",
    "ls",
    "list_dir",
    "cat",
}
_FILE_WRITE_TOOLS = {
    "edit",
    "edit_file",
    "multi_edit",
    "apply_patch",
    "write",
    "write_file",
    "write_to_file",
    "create_file",
}


def classify_tool_category(host_tool_name: str) -> str:
    """Classifies a tool name into a canonical UHAL `ActionCategory`."""
    lower = host_tool_name.strip().lower()
    if lower in _SHELL_TOOLS:
        return "shell"
    if lower in _FILE_READ_TOOLS:
        return "file_read"
    if lower in _FILE_WRITE_TOOLS:
        return "file_write"
    if any(k in lower for k in ("playwright", "puppeteer", "browser", "click", "navigate", "screenshot", "computer")):
        return "browser_gui"
    if any(k in lower for k in ("sql", "postgres", "sqlite", "mysql")) or lower == "query":
        return "sql"
    if any(k in lower for k in ("http", "fetch", "webfetch", "web_fetch", "curl", "rest_api")):
        return "http_api"
    if "subagent" in lower or lower in ("task", "agent"):
        return "subagent"
    if lower.startswith("mcp__") or "__" in lower:
        return "mcp_tool"
    return "other"


def resolve_rsion_home(override: str | os.PathLike[str] | None = None) -> Path:
    """Resolves `~/.rsion` directory (honoring explicit override and `RSION_HOME`)."""
    if override is not None and str(override).strip():
        return Path(override).expanduser().resolve()
    env_home = os.environ.get("RSION_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return (Path.home() / ".rsion").resolve()


def read_auth_token(rsion_home: str | os.PathLike[str] | None = None) -> str | None:
    """Reads `<rsion_home>/.auth_token` trimmed, or `None` if absent."""
    token_path = resolve_rsion_home(rsion_home) / ".auth_token"
    try:
        token = token_path.read_text(encoding="utf-8").strip()
        return token or None
    except OSError:
        return None


def read_daemon_pid_info(rsion_home: str | os.PathLike[str] | None = None) -> dict[str, Any] | None:
    """Reads `<rsion_home>/rsiond.pid` JSON metadata if present and valid."""
    pid_path = resolve_rsion_home(rsion_home) / "rsiond.pid"
    try:
        data = json.loads(pid_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("port"), int) and 0 < data["port"] <= 65535:
            return data
    except (OSError, ValueError, TypeError):
        pass
    return None


def discover_daemon_url(
    base_url: str | None = None,
    port: int | None = None,
    rsion_home: str | os.PathLike[str] | None = None,
) -> str:
    """Discovers active `rsiond` base URL (explicit > port > env URL > pid file > env port > 19421)."""
    if base_url and base_url.strip():
        return base_url.strip().rstrip("/")
    if port is not None and 0 < port <= 65535:
        return f"http://127.0.0.1:{port}"
    env_url = os.environ.get("RSION_DAEMON_URL", "").strip()
    if env_url:
        return env_url.rstrip("/")
    pid_info = read_daemon_pid_info(rsion_home)
    if pid_info is not None:
        return f"http://127.0.0.1:{pid_info['port']}"
    env_port = os.environ.get("RSION_DAEMON_PORT", "").strip()
    if env_port.isdigit():
        parsed = int(env_port)
        if 0 < parsed <= 65535:
            return f"http://127.0.0.1:{parsed}"
    return f"http://127.0.0.1:{DEFAULT_DAEMON_PORT}"


class RsionHttpError(RuntimeError):
    """Raised by non-fastpath control calls when `rsiond` returns a non-2xx HTTP status."""

    def __init__(self, method: str, path: str, status_code: int, body: str) -> None:
        super().__init__(f"RSION daemon {method} {path} failed with HTTP {status_code}")
        self.method = method
        self.path = path
        self.status_code = status_code
        self.body = body


class RsionClient:
    """Stdlib-only loopback HTTP client for `rsiond` with 45ms fail-open Fast Path calls."""

    def __init__(
        self,
        base_url: str | None = None,
        *,
        port: int | None = None,
        auth_token: str | None = None,
        rsion_home: str | os.PathLike[str] | None = None,
        timeout_ms: int = DEFAULT_FASTPATH_TIMEOUT_MS,
        control_timeout_ms: int = DEFAULT_CONTROL_TIMEOUT_MS,
        default_headers: dict[str, str] | None = None,
    ) -> None:
        self._explicit_base_url = base_url.strip().rstrip("/") if base_url and base_url.strip() else None
        self._explicit_port = port
        self._explicit_auth_token = auth_token.strip() if auth_token and auth_token.strip() else None
        self._rsion_home = rsion_home
        self.timeout_ms = max(1, int(timeout_ms))
        self.control_timeout_ms = max(100, int(control_timeout_ms))
        self._default_headers = dict(default_headers or {})
        self._cached_token = self._explicit_auth_token
        # Bypass OS/env HTTP proxies for loopback 127.0.0.1 communication
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def get_base_url(self) -> str:
        return discover_daemon_url(
            base_url=self._explicit_base_url,
            port=self._explicit_port,
            rsion_home=self._rsion_home,
        )

    def _get_auth_token(self, force_reload: bool = False) -> str | None:
        if self._explicit_auth_token:
            return self._explicit_auth_token
        if not force_reload and self._cached_token:
            return self._cached_token
        token = read_auth_token(self._rsion_home)
        if token:
            self._cached_token = token
        return token

    def _request_json(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        timeout_ms: int,
        require_auth: bool = True,
    ) -> dict[str, Any]:
        url = f"{self.get_base_url()}{path}"
        headers: dict[str, str] = {"Accept": "application/json", **self._default_headers}
        data: bytes | None = None
        if body is not None:
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"

        if require_auth:
            token = self._get_auth_token()
            if token:
                headers["Authorization"] = f"Bearer {token}"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        timeout_sec = max(0.001, timeout_ms / 1000.0)

        try:
            with self._opener.open(req, timeout=timeout_sec) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as err:
            err_body = ""
            try:
                err_body = err.read().decode("utf-8", errors="replace")
            except OSError:
                pass
            raise RsionHttpError(method, path, err.code, err_body) from err

    # ------------------------------------------------------------------
    # Health & Control Routes (TECH_SPEC §10.2)
    # ------------------------------------------------------------------

    def healthz(self, timeout_ms: int = 1000) -> dict[str, Any]:
        try:
            return self._request_json("GET", "/healthz", timeout_ms=timeout_ms, require_auth=False)
        except Exception as err:  # noqa: BLE001
            return {"ok": False, "version": "", "pid": 0, "error": str(err)}

    def status(self, timeout_ms: int | None = None) -> dict[str, Any]:
        return self._request_json(
            "GET",
            "/v1/status",
            timeout_ms=timeout_ms or self.control_timeout_ms,
            require_auth=True,
        )

    def pause(self, project_id: str | None = None, timeout_ms: int | None = None) -> dict[str, Any]:
        payload = {"projectId": project_id} if project_id else {}
        return self._request_json(
            "POST",
            "/v1/pause",
            payload,
            timeout_ms=timeout_ms or self.control_timeout_ms,
            require_auth=True,
        )

    def resume(self, project_id: str | None = None, timeout_ms: int | None = None) -> dict[str, Any]:
        payload = {"projectId": project_id} if project_id else {}
        return self._request_json(
            "POST",
            "/v1/resume",
            payload,
            timeout_ms=timeout_ms or self.control_timeout_ms,
            require_auth=True,
        )

    def stats(
        self,
        project_id: str | None = None,
        days: int = 14,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"days": days}
        if project_id:
            params["projectId"] = project_id
        qs = urllib.parse.urlencode(params)
        return self._request_json(
            "GET",
            f"/v1/stats?{qs}",
            timeout_ms=timeout_ms or self.control_timeout_ms,
            require_auth=True,
        )

    def execute_scripted_tool(
        self,
        asset_id: str,
        session_id: str,
        args: dict[str, Any] | None = None,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        encoded_id = urllib.parse.quote(asset_id, safe="")
        return self._request_json(
            "POST",
            f"/v1/tools/execute/{encoded_id}",
            {"sessionId": session_id, "args": args or {}},
            timeout_ms=timeout_ms or self.control_timeout_ms,
            require_auth=True,
        )

    # ------------------------------------------------------------------
    # Fast Path Routes (45ms Fail-Open Contract — TECH_SPEC §10.2 & §11.7)
    # ------------------------------------------------------------------

    def session_start(
        self,
        session_id: str,
        scope_input: dict[str, Any],
        *,
        capability: dict[str, Any] | None = None,
        policy_hints: dict[str, Any] | None = None,
        policy_key: dict[str, Any] | None = None,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        payload: dict[str, Any] = {
            "sessionId": session_id,
            "scopeInput": scope_input,
            "capability": capability or DEFAULT_SDK_PY_CAPABILITY,
        }
        if policy_hints is not None:
            payload["policyHints"] = policy_hints
        if policy_key is not None:
            payload["policyKey"] = policy_key

        try:
            return self._request_json(
                "POST",
                "/v1/fastpath/session-start",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            fallback_pid = scope_input.get("explicitProjectId") or "cluster:default"
            return {
                "sessionId": session_id,
                "episodeId": "",
                "scope": {
                    "projectId": fallback_pid,
                    "resolverType": "explicit_tag" if scope_input.get("explicitProjectId") else "session_cluster",
                    "driftAnchors": {},
                },
                "policyKey": policy_key
                or {
                    "projectId": fallback_pid,
                    "authContext": "local_dev",
                    "sensitivityTier": "internal",
                },
                "dynamicTools": [],
                "elapsedMs": elapsed_ms,
                "failOpen": True,
            }

    def intent(
        self,
        session_id: str,
        turn_id: str,
        text: str,
        *,
        scope_input: dict[str, Any] | None = None,
        host_id: str = "sdk-py",
        dedup_per_session: bool = True,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        payload: dict[str, Any] = {
            "sessionId": session_id,
            "turnId": turn_id,
            "text": text,
            "hostId": host_id,
            "dedupPerSession": dedup_per_session,
        }
        if scope_input is not None:
            payload["scopeInput"] = scope_input

        try:
            return self._request_json(
                "POST",
                "/v1/fastpath/intent",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {
                "steeringSignal": "neutral",
                "directives": [],
                "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
                "failOpen": True,
            }

    def pre_action(
        self,
        session_id: str,
        turn_id: str,
        action_id: str,
        action_category: str,
        host_tool_name: str,
        params: dict[str, Any] | None = None,
        *,
        scope_input: dict[str, Any] | None = None,
        host_id: str = "sdk-py",
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        payload: dict[str, Any] = {
            "sessionId": session_id,
            "turnId": turn_id,
            "actionId": action_id,
            "actionCategory": action_category,
            "hostToolName": host_tool_name,
            "params": params or {},
            "hostId": host_id,
        }
        if scope_input is not None:
            payload["scopeInput"] = scope_input

        try:
            return self._request_json(
                "POST",
                "/v1/fastpath/pre-action",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {
                "decision": "allow",
                "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
                "failOpen": True,
            }

    def post_action(
        self,
        session_id: str,
        turn_id: str,
        action_id: str,
        action_category: str,
        host_tool_name: str,
        status: str,
        output_text: str,
        *,
        params: dict[str, Any] | None = None,
        exit_code: int | None = None,
        http_status: int | None = None,
        dom_or_state_hash: str | None = None,
        scope_input: dict[str, Any] | None = None,
        host_id: str = "sdk-py",
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        payload: dict[str, Any] = {
            "sessionId": session_id,
            "turnId": turn_id,
            "actionId": action_id,
            "actionCategory": action_category,
            "hostToolName": host_tool_name,
            "status": status,
            "outputText": output_text,
            "hostId": host_id,
        }
        if params is not None:
            payload["params"] = params
        if exit_code is not None:
            payload["exitCode"] = exit_code
        if http_status is not None:
            payload["httpStatus"] = http_status
        if dom_or_state_hash is not None:
            payload["domOrStateHash"] = dom_or_state_hash
        if scope_input is not None:
            payload["scopeInput"] = scope_input

        try:
            return self._request_json(
                "POST",
                "/v1/fastpath/post-action",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {
                "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
                "failOpen": True,
            }

    def compact(self, session_id: str, timeout_ms: int | None = None) -> dict[str, Any]:
        try:
            return self._request_json(
                "POST",
                "/v1/fastpath/compact",
                {"sessionId": session_id},
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {"ok": False, "l0AnchorText": "", "clearedL1DedupCount": 0}

    def ingest_events(
        self,
        session_id: str,
        events: list[dict[str, Any]],
        *,
        project_id: str | None = None,
        host_id: str = "sdk-py",
        scope_input: dict[str, Any] | None = None,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "sessionId": session_id,
            "hostId": host_id,
            "events": events,
        }
        if project_id is not None:
            payload["projectId"] = project_id
        if scope_input is not None:
            payload["scopeInput"] = scope_input

        try:
            return self._request_json(
                "POST",
                "/v1/events/ingest",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {"accepted": 0, "failOpen": True}

    def close_episode(
        self,
        session_id: str,
        episode_id: str | None = None,
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"sessionId": session_id}
        if episode_id is not None:
            payload["episodeId"] = episode_id

        try:
            return self._request_json(
                "POST",
                "/v1/episodes/close",
                payload,
                timeout_ms=timeout_ms or self.timeout_ms,
                require_auth=True,
            )
        except (RsionHttpError, urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError):
            return {
                "episodeId": episode_id or "",
                "frictionScore": 0,
                "queued": False,
                "reflectionState": "fail_open",
                "failOpen": True,
            }
