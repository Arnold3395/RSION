"""Type 4 Python Agent framework middleware for LangGraph, CrewAI, Google ADK, and OpenAI Agents SDK."""

from __future__ import annotations

import functools
import inspect
import json
import os
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, TypeVar

from .client import DEFAULT_SDK_PY_CAPABILITY, RsionClient, classify_tool_category
from .redaction import redact_object, redact_text

F = TypeVar("F", bound=Callable[..., Any])


def _gen_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def format_guard_block_text(guard: dict[str, Any]) -> str:
    parts = [f"[RSION Guard Blocked] {guard.get('message', 'Action blocked by RSION guard')}"]
    suggested = guard.get("suggestedFix")
    if suggested:
        parts.append(f"Suggested fix: {suggested}")
    rule_id = guard.get("constitutionRuleId")
    if rule_id:
        parts.append(f"Rule: {rule_id}")
    return "\n".join(parts)


def format_rescue_text(rescue: dict[str, Any]) -> str:
    lines = ["<rsion_rescue>", f"Verified fix: {rescue.get('verifiedFix', '')}"]
    dead_ends = rescue.get("avoidDeadEnds") or []
    if dead_ends:
        lines.append(f"Avoid dead ends: {'; '.join(str(x) for x in dead_ends)}")
    lines.append("</rsion_rescue>")
    return "\n".join(lines)


def _format_l1_directives(directives: list[dict[str, Any]]) -> str | None:
    blocks: list[str] = []
    for d in directives:
        kind = d.get("kind")
        if kind == "WarmStartPacket":
            content = str(d.get("content", "")).strip()
            if content:
                blocks.append(content)
        elif kind == "SkillDispatch":
            if d.get("mode") == "full_body" and d.get("body"):
                blocks.append(f"[Skill: {d.get('name')} ({d.get('slug')})]\n{d.get('body')}")
            else:
                blocks.append(
                    f"[Skill Index: {d.get('name')} ({d.get('slug')})] {d.get('description', '')}"
                )
        elif kind == "PreActionGuard":
            fix = d.get("suggestedFix")
            blocks.append(f"[Advisory] {d.get('message', '')}" + (f" | Fix: {fix}" if fix else ""))
        elif kind == "PostFailureRescue":
            blocks.append(f"[Rescue] {d.get('verifiedFix', '')}")
    return "\n\n".join(blocks) if blocks else None


class RsionToolBlockedError(RuntimeError):
    """Raised when `PreActionGuard` returns `decision == 'block'` under `on_block='raise'`."""

    def __init__(self, guard: dict[str, Any]) -> None:
        super().__init__(format_guard_block_text(guard))
        self.guard = guard


@dataclass
class BeforeModelCallResult:
    turn_id: str
    system_prompt: str
    user_prompt: str
    locked_l0: str | None = None
    l1_context: str | None = None
    steering_signal: str = "neutral"
    directives: list[dict[str, Any]] = field(default_factory=list)
    fail_open: bool = False


@dataclass
class BeforeToolCallResult:
    turn_id: str
    action_id: str
    decision: str
    blocked: bool
    guard: dict[str, Any] | None = None
    warning: str | None = None
    fail_open: bool = False


@dataclass
class AfterToolCallResult:
    turn_id: str
    action_id: str
    output: str
    transformed: bool = False
    error_signature: str | None = None
    rescue: dict[str, Any] | None = None
    transform: dict[str, Any] | None = None
    fail_open: bool = False


class _OpenAIAgentsRunHooksAdapter:
    """Duck-typed RunHooks adapter compatible with OpenAI Agents SDK lifecycle callbacks."""

    def __init__(self, middleware: RsionMiddleware) -> None:
        self._mw = middleware
        self._active_actions: dict[str, tuple[str, str]] = {}

    def on_agent_start(self, _context: Any, _agent: Any) -> dict[str, Any]:
        return self._mw.start_session()

    def on_tool_start(self, _context: Any, _agent: Any, tool: Any, arguments: dict[str, Any] | None = None) -> BeforeToolCallResult:
        tool_name = getattr(tool, "name", str(tool))
        res = self._mw.before_tool_call(tool_name=tool_name, params=arguments or {})
        self._active_actions[tool_name] = (res.turn_id, res.action_id)
        if res.blocked and res.guard is not None:
            raise RsionToolBlockedError(res.guard)
        return res

    def on_tool_end(self, _context: Any, _agent: Any, tool: Any, result: Any) -> AfterToolCallResult:
        tool_name = getattr(tool, "name", str(tool))
        turn_id, action_id = self._active_actions.pop(tool_name, (None, None))
        output_text = result if isinstance(result, str) else json.dumps(result, default=str)
        return self._mw.after_tool_call(
            tool_name=tool_name,
            output=output_text,
            status="ok",
            turn_id=turn_id,
            action_id=action_id,
        )

    def on_agent_end(self, _context: Any, _agent: Any, _output: Any = None) -> dict[str, Any]:
        return self._mw.on_session_end()


class RsionMiddleware:
    """Framework-agnostic Python middleware with automatic redaction, L0 lock, and 45ms fail-open."""

    def __init__(
        self,
        client: RsionClient | None = None,
        *,
        session_id: str | None = None,
        scope_input: dict[str, Any] | None = None,
        policy_hints: dict[str, Any] | None = None,
        capability: dict[str, Any] | None = None,
        host_id: str = "sdk-py",
        redact: bool = True,
        dedup_per_session: bool = True,
    ) -> None:
        self.client = client or RsionClient()
        self.session_id = session_id or _gen_id("sess")
        self.scope_input = dict(scope_input) if scope_input is not None else {"cwd": os.getcwd()}
        self.policy_hints = policy_hints
        base_cap = dict(capability or DEFAULT_SDK_PY_CAPABILITY)
        base_cap["hostId"] = host_id
        self.capability = base_cap
        self.host_id = host_id
        self.redact = redact
        self.dedup_per_session = dedup_per_session

        self._started = False
        self._turn_counter = 0
        self._current_turn_id = "turn_1"
        self.scope: dict[str, Any] | None = None
        self.policy_key: dict[str, Any] | None = None
        self.locked_l0: str | None = None
        self.dynamic_tools: list[dict[str, Any]] = []

    def _maybe_redact_text(self, text: str) -> str:
        return redact_text(text) if self.redact else text

    def _maybe_redact_params(self, params: dict[str, Any]) -> dict[str, Any]:
        return redact_object(params) if self.redact else dict(params)

    def start_session(self) -> dict[str, Any]:
        self._started = True
        res = self.client.session_start(
            self.session_id,
            self.scope_input,
            capability=self.capability,
            policy_hints=self.policy_hints,
        )
        self.scope = res.get("scope")
        self.policy_key = res.get("policyKey")
        warm = res.get("warmStart")
        if self.locked_l0 is None and isinstance(warm, dict):
            content = str(warm.get("content", "")).strip()
            if content:
                self.locked_l0 = content
        if not self.dynamic_tools and isinstance(res.get("dynamicTools"), list):
            self.dynamic_tools = list(res["dynamicTools"])
        return res

    def _ensure_started(self) -> None:
        if not self._started:
            self.start_session()

    def before_model_call(
        self,
        user_prompt: str,
        *,
        system_prompt: str = "",
        turn_id: str | None = None,
    ) -> BeforeModelCallResult:
        self._ensure_started()
        self._turn_counter += 1
        tid = turn_id or f"turn_{self._turn_counter}"
        self._current_turn_id = tid

        res = self.client.intent(
            self.session_id,
            tid,
            self._maybe_redact_text(user_prompt),
            scope_input=self.scope_input,
            host_id=self.host_id,
            dedup_per_session=self.dedup_per_session,
        )

        decorated_system = system_prompt
        if self.locked_l0 and "<rsion_project_memory>" not in decorated_system:
            l0_block = f"<rsion_project_memory>\n{self.locked_l0}\n</rsion_project_memory>"
            decorated_system = f"{decorated_system}\n\n{l0_block}" if decorated_system else l0_block

        directives = list(res.get("directives") or [])
        l1_context = _format_l1_directives(directives)
        decorated_user = (
            f"{user_prompt}\n\n<rsion_context>\n{l1_context}\n</rsion_context>"
            if l1_context
            else user_prompt
        )

        return BeforeModelCallResult(
            turn_id=tid,
            system_prompt=decorated_system,
            user_prompt=decorated_user,
            locked_l0=self.locked_l0,
            l1_context=l1_context,
            steering_signal=str(res.get("steeringSignal", "neutral")),
            directives=directives,
            fail_open=bool(res.get("failOpen", False)),
        )

    def before_tool_call(
        self,
        tool_name: str,
        params: dict[str, Any] | None = None,
        *,
        action_category: str | None = None,
        turn_id: str | None = None,
        action_id: str | None = None,
    ) -> BeforeToolCallResult:
        self._ensure_started()
        tid = turn_id or self._current_turn_id
        aid = action_id or _gen_id("act")
        category = action_category or classify_tool_category(tool_name)
        safe_params = self._maybe_redact_params(params or {})

        res = self.client.pre_action(
            self.session_id,
            tid,
            aid,
            category,
            tool_name,
            safe_params,
            scope_input=self.scope_input,
            host_id=self.host_id,
        )
        decision = str(res.get("decision", "allow"))
        guard = res.get("guard") if isinstance(res.get("guard"), dict) else None
        warning = guard.get("message") if decision == "warn" and guard else None
        return BeforeToolCallResult(
            turn_id=tid,
            action_id=aid,
            decision=decision,
            blocked=decision == "block",
            guard=guard,
            warning=warning,
            fail_open=bool(res.get("failOpen", False)),
        )

    def after_tool_call(
        self,
        tool_name: str,
        output: str,
        *,
        status: str = "ok",
        params: dict[str, Any] | None = None,
        exit_code: int | None = None,
        http_status: int | None = None,
        dom_or_state_hash: str | None = None,
        action_category: str | None = None,
        turn_id: str | None = None,
        action_id: str | None = None,
    ) -> AfterToolCallResult:
        self._ensure_started()
        tid = turn_id or self._current_turn_id
        aid = action_id or _gen_id("act")
        category = action_category or classify_tool_category(tool_name)
        safe_params = self._maybe_redact_params(params) if params is not None else None
        safe_output = self._maybe_redact_text(output)

        res = self.client.post_action(
            self.session_id,
            tid,
            aid,
            category,
            tool_name,
            status,
            safe_output,
            params=safe_params,
            exit_code=exit_code,
            http_status=http_status,
            dom_or_state_hash=dom_or_state_hash,
            scope_input=self.scope_input,
            host_id=self.host_id,
        )

        transform = res.get("transform") if isinstance(res.get("transform"), dict) else None
        rescue = res.get("rescue") if isinstance(res.get("rescue"), dict) else None

        final_output = output
        transformed = False
        if transform and isinstance(transform.get("transformedOutput"), str):
            final_output = transform["transformedOutput"]
            transformed = True
        if rescue:
            rescue_block = format_rescue_text(rescue)
            final_output = f"{final_output}\n\n{rescue_block}" if final_output else rescue_block

        return AfterToolCallResult(
            turn_id=tid,
            action_id=aid,
            output=final_output,
            transformed=transformed,
            error_signature=res.get("errorSignature"),
            rescue=rescue,
            transform=transform,
            fail_open=bool(res.get("failOpen", False)),
        )

    def wrap_tool(
        self,
        fn: F | None = None,
        *,
        name: str | None = None,
        category: str | None = None,
        on_block: str = "raise",
    ) -> Any:
        """Wraps a sync or async tool callable with RSION pre/post guards and failure rescue."""

        def _decorate(func: F) -> F:
            tool_name = name or getattr(func, "__name__", "tool")
            tool_category = category or classify_tool_category(tool_name)

            def _bind_params(args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
                try:
                    sig = inspect.signature(func)
                    bound = sig.bind_partial(*args, **kwargs)
                    return dict(bound.arguments)
                except (ValueError, TypeError):
                    params_map: dict[str, Any] = dict(kwargs)
                    if args:
                        params_map["args"] = list(args)
                    return params_map

            if inspect.iscoroutinefunction(func):

                @functools.wraps(func)
                async def _async_wrapper(*args: Any, **kwargs: Any) -> Any:
                    params = _bind_params(args, kwargs)
                    pre = self.before_tool_call(tool_name, params, action_category=tool_category)
                    if pre.blocked and pre.guard is not None:
                        if on_block == "return_error":
                            return format_guard_block_text(pre.guard)
                        raise RsionToolBlockedError(pre.guard)
                    try:
                        result = await func(*args, **kwargs)
                        out_text = result if isinstance(result, str) else json.dumps(result, default=str)
                        post = self.after_tool_call(
                            tool_name,
                            out_text,
                            status="ok",
                            params=params,
                            action_category=tool_category,
                            turn_id=pre.turn_id,
                            action_id=pre.action_id,
                        )
                        if isinstance(result, str) and (post.transformed or post.rescue):
                            return post.output
                        return result
                    except Exception as err:
                        post = self.after_tool_call(
                            tool_name,
                            str(err),
                            status="error",
                            params=params,
                            action_category=tool_category,
                            turn_id=pre.turn_id,
                            action_id=pre.action_id,
                        )
                        if post.rescue is not None:
                            raise RuntimeError(f"{err}\n\n{format_rescue_text(post.rescue)}") from err
                        raise

                return _async_wrapper  # type: ignore[return-value]

            @functools.wraps(func)
            def _sync_wrapper(*args: Any, **kwargs: Any) -> Any:
                params = _bind_params(args, kwargs)
                pre = self.before_tool_call(tool_name, params, action_category=tool_category)
                if pre.blocked and pre.guard is not None:
                    if on_block == "return_error":
                        return format_guard_block_text(pre.guard)
                    raise RsionToolBlockedError(pre.guard)
                try:
                    result = func(*args, **kwargs)
                    out_text = result if isinstance(result, str) else json.dumps(result, default=str)
                    post = self.after_tool_call(
                        tool_name,
                        out_text,
                        status="ok",
                        params=params,
                        action_category=tool_category,
                        turn_id=pre.turn_id,
                        action_id=pre.action_id,
                    )
                    if isinstance(result, str) and (post.transformed or post.rescue):
                        return post.output
                    return result
                except Exception as err:
                    post = self.after_tool_call(
                        tool_name,
                        str(err),
                        status="error",
                        params=params,
                        action_category=tool_category,
                        turn_id=pre.turn_id,
                        action_id=pre.action_id,
                    )
                    if post.rescue is not None:
                        raise RuntimeError(f"{err}\n\n{format_rescue_text(post.rescue)}") from err
                    raise

            return _sync_wrapper  # type: ignore[return-value]

        if fn is not None:
            return _decorate(fn)
        return _decorate

    def on_compact(self) -> dict[str, Any]:
        res = self.client.compact(self.session_id)
        if not self.locked_l0 and res.get("l0AnchorText"):
            self.locked_l0 = str(res["l0AnchorText"])
        return res

    def on_session_end(self) -> dict[str, Any]:
        return self.client.close_episode(self.session_id)

    # ------------------------------------------------------------------
    # Framework-Specific Duck-Typed Adapters (Zero External Deps)
    # ------------------------------------------------------------------

    def as_langgraph_node(
        self,
        node_fn: Callable[[dict[str, Any]], dict[str, Any]],
        *,
        name: str | None = None,
    ) -> Callable[[dict[str, Any]], dict[str, Any]]:
        """Wraps a LangGraph node callable `(state) -> state` with RSION telemetry & rescue."""
        node_name = name or getattr(node_fn, "__name__", "langgraph_node")

        @functools.wraps(node_fn)
        def _wrapped(state: dict[str, Any]) -> dict[str, Any]:
            pre = self.before_tool_call(node_name, state, action_category="subagent")
            if pre.blocked and pre.guard is not None:
                raise RsionToolBlockedError(pre.guard)
            try:
                out_state = node_fn(state)
                self.after_tool_call(
                    node_name,
                    json.dumps(out_state, default=str),
                    status="ok",
                    params=state,
                    action_category="subagent",
                    turn_id=pre.turn_id,
                    action_id=pre.action_id,
                )
                return out_state
            except Exception as err:
                post = self.after_tool_call(
                    node_name,
                    str(err),
                    status="error",
                    params=state,
                    action_category="subagent",
                    turn_id=pre.turn_id,
                    action_id=pre.action_id,
                )
                if post.rescue is not None:
                    raise RuntimeError(f"{err}\n\n{format_rescue_text(post.rescue)}") from err
                raise

        return _wrapped

    def as_crewai_tool_hooks(self) -> dict[str, Callable[..., Any]]:
        """Returns `{before_tool_call, after_tool_call}` hooks suitable for CrewAI tool execution."""

        def _before(tool_name: str, tool_input: dict[str, Any] | None = None) -> dict[str, Any]:
            res = self.before_tool_call(tool_name, tool_input or {})
            return {
                "allow": not res.blocked,
                "decision": res.decision,
                "reason": format_guard_block_text(res.guard) if res.blocked and res.guard else None,
                "warning": res.warning,
                "action_id": res.action_id,
            }

        def _after(
            tool_name: str,
            output: str,
            *,
            is_error: bool = False,
            action_id: str | None = None,
        ) -> str:
            res = self.after_tool_call(
                tool_name,
                output,
                status="error" if is_error else "ok",
                action_id=action_id,
            )
            return res.output

        return {"before_tool_call": _before, "after_tool_call": _after}

    def as_adk_callbacks(self) -> dict[str, Callable[..., Any]]:
        """Returns Google ADK-compatible `{before_model_callback, before_tool_callback, after_tool_callback}`."""

        def _before_model(user_prompt: str, system_prompt: str = "") -> BeforeModelCallResult:
            return self.before_model_call(user_prompt, system_prompt=system_prompt)

        def _before_tool(tool_name: str, args: dict[str, Any] | None = None) -> dict[str, Any] | None:
            res = self.before_tool_call(tool_name, args or {})
            if res.blocked and res.guard is not None:
                return {"error": format_guard_block_text(res.guard), "blocked": True}
            return None

        def _after_tool(
            tool_name: str,
            args: dict[str, Any] | None,
            tool_response: Any,
            *,
            is_error: bool = False,
        ) -> Any:
            out_text = tool_response if isinstance(tool_response, str) else json.dumps(tool_response, default=str)
            res = self.after_tool_call(
                tool_name,
                out_text,
                status="error" if is_error else "ok",
                params=args,
            )
            if isinstance(tool_response, str) and (res.transformed or res.rescue):
                return res.output
            if isinstance(tool_response, dict) and res.rescue:
                return {**tool_response, "_rsion_rescue": res.rescue}
            return tool_response

        return {
            "before_model_callback": _before_model,
            "before_tool_callback": _before_tool,
            "after_tool_callback": _after_tool,
        }

    def as_openai_agents_hooks(self) -> _OpenAIAgentsRunHooksAdapter:
        """Returns a duck-typed RunHooks object compatible with OpenAI Agents SDK."""
        return _OpenAIAgentsRunHooksAdapter(self)


def wrap_tool(
    fn: F | None = None,
    name: str | None = None,
    category: str | None = None,
    *,
    client: RsionClient | None = None,
    middleware: RsionMiddleware | None = None,
    session_id: str | None = None,
    scope_input: dict[str, Any] | None = None,
    on_block: str = "raise",
) -> Any:
    """Top-level `wrap_tool(fn, name, category)` helper per TECH_SPEC §11.7."""
    mw = middleware or RsionMiddleware(
        client=client,
        session_id=session_id,
        scope_input=scope_input,
    )
    return mw.wrap_tool(fn, name=name, category=category, on_block=on_block)
