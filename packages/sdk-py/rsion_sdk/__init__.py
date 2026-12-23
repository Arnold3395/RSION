"""RSION zero-dependency Python 3.10+ HTTP/IPC client and Agent framework middleware."""

from .client import (
    DEFAULT_CONTROL_TIMEOUT_MS,
    DEFAULT_DAEMON_PORT,
    DEFAULT_FASTPATH_TIMEOUT_MS,
    DEFAULT_SDK_PY_CAPABILITY,
    RsionClient,
    RsionHttpError,
    classify_tool_category,
    discover_daemon_url,
    read_auth_token,
    read_daemon_pid_info,
    resolve_rsion_home,
)
from .middleware import (
    AfterToolCallResult,
    BeforeModelCallResult,
    BeforeToolCallResult,
    RsionMiddleware,
    RsionToolBlockedError,
    format_guard_block_text,
    format_rescue_text,
    wrap_tool,
)
from .redaction import redact_object, redact_text

__version__ = "0.1.0"

__all__ = [
    "__version__",
    "DEFAULT_CONTROL_TIMEOUT_MS",
    "DEFAULT_DAEMON_PORT",
    "DEFAULT_FASTPATH_TIMEOUT_MS",
    "DEFAULT_SDK_PY_CAPABILITY",
    "RsionClient",
    "RsionHttpError",
    "RsionMiddleware",
    "RsionToolBlockedError",
    "BeforeModelCallResult",
    "BeforeToolCallResult",
    "AfterToolCallResult",
    "classify_tool_category",
    "discover_daemon_url",
    "format_guard_block_text",
    "format_rescue_text",
    "read_auth_token",
    "read_daemon_pid_info",
    "redact_object",
    "redact_text",
    "resolve_rsion_home",
    "wrap_tool",
]
