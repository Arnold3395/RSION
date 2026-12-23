"""Stdlib unittest suite for `packages/sdk-py` verifying TECH_SPEC §10.2 & §11.7."""

from __future__ import annotations

import asyncio
import http.server
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

from rsion_sdk import (
    RsionClient,
    RsionHttpError,
    RsionMiddleware,
    RsionToolBlockedError,
    classify_tool_category,
    discover_daemon_url,
    read_auth_token,
    redact_object,
    redact_text,
    wrap_tool,
)


class _MockDaemonState:
    def __init__(self, token: str) -> None:
        self.token = token
        self.latency_sec = 0.0
        self.l0_content = "[Preferences] Always run pytest -q before commit."
        self.requests: list[dict[str, Any]] = []
        self.injected_l1: set[str] = set()


def _make_handler(state: _MockDaemonState) -> type[http.server.BaseHTTPRequestHandler]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
                # Expected when client enforces 45ms fail-open timeout mid-response
                pass

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization", "")
            if auth != f"Bearer {state.token}":
                self._send_json(401, {"error": "unauthorized"})
                return False
            return True

        def _read_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
            return json.loads(raw) if raw.strip() else {}

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/healthz":
                self._send_json(200, {"ok": True, "version": "0.1.0", "pid": os.getpid()})
                return
            if not self._check_auth():
                return
            if state.latency_sec > 0:
                time.sleep(state.latency_sec)
            state.requests.append({"method": "GET", "path": self.path, "body": None})
            if self.path == "/v1/status":
                self._send_json(200, {"ok": True, "version": "0.1.0", "paused": False})
            elif self.path.startswith("/v1/stats"):
                self._send_json(200, {"totalSessions": 1, "rescuesDelivered": 1})
            else:
                self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_auth():
                return
            body = self._read_body()
            if state.latency_sec > 0:
                time.sleep(state.latency_sec)
            state.requests.append({"method": "POST", "path": self.path, "body": body})

            if self.path == "/v1/fastpath/session-start":
                pid = body.get("scopeInput", {}).get("explicitProjectId") or "custom:py-app"
                self._send_json(
                    200,
                    {
                        "sessionId": body["sessionId"],
                        "episodeId": "ep_py_1",
                        "scope": {"projectId": pid, "resolverType": "explicit_tag", "driftAnchors": {}},
                        "policyKey": {
                            "projectId": pid,
                            "authContext": "local_dev",
                            "sensitivityTier": "internal",
                        },
                        "warmStart": {
                            "kind": "WarmStartPacket",
                            "interventionId": "int_l0",
                            "layer": "L0",
                            "cachePlacement": "session_stable_prefix",
                            "content": state.l0_content,
                            "assetIds": ["a_l0"],
                            "estimatedTokens": 12,
                        },
                        "dynamicTools": [],
                        "elapsedMs": 1.0,
                        "failOpen": False,
                    },
                )
                return

            if self.path == "/v1/fastpath/intent":
                sid = body["sessionId"]
                directives = []
                if sid not in state.injected_l1:
                    state.injected_l1.add(sid)
                    directives.append(
                        {
                            "kind": "WarmStartPacket",
                            "interventionId": "int_l1",
                            "layer": "L1",
                            "cachePlacement": "turn_trailing_annotation",
                            "content": "Use parameterized SQL queries.",
                            "assetIds": ["a_l1"],
                            "estimatedTokens": 8,
                        }
                    )
                self._send_json(
                    200,
                    {
                        "steeringSignal": "neutral",
                        "directives": directives,
                        "elapsedMs": 1.0,
                        "failOpen": False,
                    },
                )
                return

            if self.path == "/v1/fastpath/pre-action":
                cmd = str(body.get("params", {}).get("command", ""))
                if "--no-verify" in cmd or "DROP DATABASE" in cmd:
                    self._send_json(
                        200,
                        {
                            "decision": "block",
                            "guard": {
                                "kind": "PreActionGuard",
                                "interventionId": "int_guard",
                                "severity": "block_recommended",
                                "message": "Destructive or hook-bypassing action blocked",
                                "suggestedFix": "Remove --no-verify",
                                "assetId": "constitution:CONST_NO_SKIP_HOOKS",
                                "assetVersion": 1,
                                "constitutionRuleId": "CONST_NO_SKIP_HOOKS",
                            },
                            "elapsedMs": 1.0,
                            "failOpen": False,
                        },
                    )
                else:
                    self._send_json(200, {"decision": "allow", "elapsedMs": 1.0, "failOpen": False})
                return

            if self.path == "/v1/fastpath/post-action":
                out_text = str(body.get("outputText", ""))
                resp: dict[str, Any] = {"elapsedMs": 1.0, "failOpen": False}
                if body.get("status") == "error" and "relation missing" in out_text:
                    resp["errorSignature"] = "sql:deadbeef01234567"
                    resp["rescue"] = {
                        "kind": "PostFailureRescue",
                        "interventionId": "int_rescue",
                        "matchedErrorSignature": "sql:deadbeef01234567",
                        "verifiedFix": "Qualify table with billing.orders schema",
                        "avoidDeadEnds": ["recreating table"],
                        "assetId": "gene_sql",
                        "assetVersion": 1,
                    }
                if len(out_text) > 200:
                    resp["transform"] = {
                        "kind": "ObservationTransform",
                        "interventionId": "int_tr",
                        "pluginId": "plug_compact",
                        "transformedOutput": "compacted-result",
                        "tokensSaved": 120,
                    }
                self._send_json(200, resp)
                return

            if self.path == "/v1/fastpath/compact":
                cleared = 1 if body["sessionId"] in state.injected_l1 else 0
                state.injected_l1.discard(body["sessionId"])
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "l0AnchorText": state.l0_content,
                        "clearedL1DedupCount": cleared,
                    },
                )
                return

            if self.path == "/v1/events/ingest":
                self._send_json(202, {"accepted": len(body.get("events", []))})
                return

            if self.path == "/v1/episodes/close":
                self._send_json(
                    200,
                    {
                        "episodeId": body.get("episodeId") or "ep_py_1",
                        "frictionScore": 0,
                        "queued": False,
                        "reflectionState": "completed",
                    },
                )
                return

            if self.path == "/v1/pause":
                self._send_json(200, {"ok": True, "paused": True})
                return

            if self.path == "/v1/resume":
                self._send_json(200, {"ok": True, "paused": False})
                return

            if self.path.startswith("/v1/tools/execute/"):
                self._send_json(200, {"ok": True, "output": "tool-ran", "exitCode": 0, "durationMs": 2})
                return

            self._send_json(404, {"error": "not_found"})

    return Handler


class TestRsionSdkPy(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _MockDaemonState(token="test-secret-token-py")
        self.server = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), _make_handler(self.state)
        )
        self.port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    def test_discovery_and_auth(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / ".auth_token").write_text(f"{self.state.token}\n", encoding="utf-8")
            (home / "rsiond.pid").write_text(
                json.dumps({"pid": os.getpid(), "port": self.port}), encoding="utf-8"
            )
            self.assertEqual(read_auth_token(home), self.state.token)
            self.assertEqual(discover_daemon_url(rsion_home=home), self.base_url)

            client = RsionClient(rsion_home=home)
            self.assertTrue(client.healthz()["ok"])
            self.assertTrue(client.status()["ok"])

        bad_client = RsionClient(base_url=self.base_url, auth_token="bad-token")
        self.assertTrue(bad_client.healthz()["ok"])
        with self.assertRaises(RsionHttpError) as ctx:
            bad_client.status()
        self.assertEqual(ctx.exception.status_code, 401)

    def test_redaction_and_tool_classification(self) -> None:
        secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"
        dsn = "postgres://admin:SuperSecret99@db.local:5432/orders"
        redacted = redact_text(f"key={secret} dsn={dsn}")
        self.assertNotIn(secret, redacted)
        self.assertNotIn("SuperSecret99", redacted)
        self.assertIn("<REDACTED_ANTHROPIC_KEY_", redacted)
        self.assertIn("<REDACTED_CONN_STR_", redacted)

        obj = redact_object({"api_key": "raw-secret-val", "cmd": f"curl {secret}"})
        self.assertNotIn("raw-secret-val", json.dumps(obj))
        self.assertNotIn(secret, json.dumps(obj))

        self.assertEqual(classify_tool_category("powershell"), "shell")
        self.assertEqual(classify_tool_category("postgres_query"), "sql")
        self.assertEqual(classify_tool_category("playwright_click"), "browser_gui")

    def test_client_endpoints_and_fail_open_timeout(self) -> None:
        client = RsionClient(base_url=self.base_url, auth_token=self.state.token, timeout_ms=45)
        start = client.session_start("py-s1", {"explicitProjectId": "custom:py-demo"})
        self.assertFalse(start["failOpen"])
        self.assertEqual(start["episodeId"], "ep_py_1")

        # Verify exact TECH_SPEC §10.2 routes
        client.intent("py-s1", "t1", "run query")
        client.pre_action("py-s1", "t1", "a1", "sql", "postgres_query", {"sql": "SELECT 1"})
        client.post_action("py-s1", "t1", "a1", "sql", "postgres_query", "ok", "rows=1")
        client.compact("py-s1")
        client.ingest_events("py-s1", [{"type": "UserIntentOrSteering"}])
        client.close_episode("py-s1")
        self.assertTrue(client.pause()["paused"])
        self.assertFalse(client.resume()["paused"])
        self.assertEqual(client.stats()["totalSessions"], 1)
        self.assertTrue(client.execute_scripted_tool("asset-1", "py-s1", {"arg": 1})["ok"])

        recorded_paths = [r["path"] for r in self.state.requests]
        for expected in (
            "/v1/fastpath/session-start",
            "/v1/fastpath/intent",
            "/v1/fastpath/pre-action",
            "/v1/fastpath/post-action",
            "/v1/fastpath/compact",
            "/v1/events/ingest",
            "/v1/episodes/close",
            "/v1/pause",
            "/v1/resume",
            "/v1/tools/execute/asset-1",
        ):
            self.assertIn(expected, recorded_paths)

        # Hard 45ms fail-open timeout when daemon stalls
        self.state.latency_sec = 0.25
        t0 = time.perf_counter()
        pre = client.pre_action("py-s1", "t2", "a2", "shell", "bash", {"command": "echo hi"})
        dt_ms = (time.perf_counter() - t0) * 1000.0
        self.assertTrue(pre["failOpen"])
        self.assertEqual(pre["decision"], "allow")
        self.assertLess(dt_ms, 200.0)
        self.state.latency_sec = 0.0

        # Unreachable daemon fails open cleanly
        offline = RsionClient(base_url="http://127.0.0.1:1", auth_token="x", timeout_ms=45)
        self.assertTrue(offline.intent("s-off", "t1", "hello")["failOpen"])
        self.assertFalse(offline.healthz(timeout_ms=50)["ok"])

    def test_middleware_wrap_tool_and_framework_adapters(self) -> None:
        client = RsionClient(base_url=self.base_url, auth_token=self.state.token)
        mw = RsionMiddleware(client=client, scope_input={"explicitProjectId": "custom:py-mw"})

        secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD"
        turn1 = mw.before_model_call(f"Query billing with {secret}", system_prompt="Base prompt")
        self.assertIn("<rsion_project_memory>", turn1.system_prompt)
        self.assertIn("<rsion_context>", turn1.user_prompt)

        # Turn 2 keeps identical L0 prefix and de-dups L1
        turn2 = mw.before_model_call("Follow-up step", system_prompt="Base prompt")
        self.assertEqual(turn2.system_prompt, turn1.system_prompt)
        self.assertIsNone(turn2.l1_context)

        # wrap_tool blocks dangerous command
        @wrap_tool(name="bash", category="shell", middleware=mw)
        def run_shell(command: str) -> str:
            return f"ran {command}"

        with self.assertRaises(RsionToolBlockedError):
            run_shell(command="git commit --no-verify -m bad")

        # wrap_tool compacts verbose output & attaches rescue on error
        @mw.wrap_tool(name="postgres_query", category="sql")
        def run_sql(sql: str) -> str:
            if "bad_table" in sql:
                raise ValueError("relation missing: orders")
            return "row " * 80

        self.assertEqual(run_sql("SELECT * FROM billing.orders"), "compacted-result")
        with self.assertRaisesRegex(RuntimeError, "billing.orders"):
            run_sql("SELECT * FROM bad_table")

        # Async wrap_tool works seamlessly
        @mw.wrap_tool(name="http_fetch", category="http_api")
        async def fetch_async(url: str) -> str:
            return f"ok:{url}"

        self.assertEqual(asyncio.run(fetch_async("https://example.com")), "ok:https://example.com")

        # Framework adapters: LangGraph, CrewAI, Google ADK, OpenAI Agents SDK
        lg_node = mw.as_langgraph_node(lambda st: {"done": True, "in": st.get("x")}, name="planner")
        self.assertEqual(lg_node({"x": 1}), {"done": True, "in": 1})

        crew_hooks = mw.as_crewai_tool_hooks()
        self.assertFalse(crew_hooks["before_tool_call"]("bash", {"command": "git commit --no-verify"})["allow"])
        self.assertEqual(crew_hooks["after_tool_call"]("bash", "z" * 250), "compacted-result")

        adk = mw.as_adk_callbacks()
        self.assertIsNotNone(adk["before_tool_callback"]("bash", {"command": "git commit --no-verify"}))
        self.assertIsNone(adk["before_tool_callback"]("bash", {"command": "pytest"}))

        oa_hooks = mw.as_openai_agents_hooks()

        class _DummyTool:
            name = "bash"

        oa_hooks.on_agent_start(None, None)
        with self.assertRaises(RsionToolBlockedError):
            oa_hooks.on_tool_start(None, None, _DummyTool(), {"command": "git commit --no-verify"})
        oa_hooks.on_agent_end(None, None)

        # Compact resets L1 dedup so Turn 3 receives L1 again
        compact_res = mw.on_compact()
        self.assertTrue(compact_res["ok"])
        turn3 = mw.before_model_call("Post-compact prompt", system_prompt="Base prompt")
        self.assertIsNotNone(turn3.l1_context)

        # Ensure zero plaintext secret ever reached daemon
        all_traffic = json.dumps(self.state.requests)
        self.assertNotIn(secret, all_traffic)


if __name__ == "__main__":
    unittest.main()
