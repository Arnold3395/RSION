"""Zero-dependency secret redaction helpers aligned with TECH_SPEC §4.1."""

from __future__ import annotations

import re
from typing import Any

_RULES: tuple[tuple[str, re.Pattern[str], str], ...] = (
    (
        "PRIVATE_KEY",
        re.compile(
            r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,32768}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----"
        ),
        "full",
    ),
    (
        "CONN_STR",
        re.compile(
            r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|https?)://"
            r"[^\s:@\"'`<>]{1,128}:[^\s@\"'`<>]{1,256}@[^\s\"'`<>)}\],;]{1,512}",
            re.IGNORECASE,
        ),
        "full",
    ),
    (
        "JWT",
        re.compile(
            r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{10,512}={0,2}(?![A-Za-z0-9_-])"
        ),
        "full",
    ),
    (
        "ANTHROPIC_KEY",
        re.compile(r"(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])"),
        "full",
    ),
    (
        "OPENAI_KEY",
        re.compile(
            r"(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,256}(?![A-Za-z0-9_-])"
        ),
        "full",
    ),
    (
        "GITHUB_TOKEN",
        re.compile(
            r"(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{22,255})(?![A-Za-z0-9_])"
        ),
        "full",
    ),
    (
        "AWS_KEY",
        re.compile(r"(?<![A-Za-z0-9])(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}(?![A-Za-z0-9])"),
        "full",
    ),
    (
        "GOOGLE_KEY",
        re.compile(r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])"),
        "full",
    ),
    (
        "STRIPE_KEY",
        re.compile(
            r"(?<![A-Za-z0-9_])(?:[rs]k_(?:live|test)_[0-9A-Za-z]{24,256}|whsec_[0-9A-Za-z]{24,256})(?![A-Za-z0-9_])"
        ),
        "full",
    ),
    (
        "SLACK_TOKEN",
        re.compile(r"(?<![A-Za-z0-9-])xox[baprs]-[0-9A-Za-z-]{10,256}(?![A-Za-z0-9-])"),
        "full",
    ),
    (
        "BEARER",
        re.compile(
            r"(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/-]{12,512}=*)",
            re.IGNORECASE,
        ),
        "bearer",
    ),
    (
        "SECRET",
        re.compile(
            r"\b((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|db_pass)\s*[:=]\s*[\"']?)([^\s\"',;}{]{8,256})",
            re.IGNORECASE,
        ),
        "inline",
    ),
)

_SENSITIVE_KEY_RE = re.compile(
    r"(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|authorization|credential)",
    re.IGNORECASE,
)
_REDACTED_RE = re.compile(r"^<REDACTED_[A-Z_]+_\d+>$")


def redact_text(text: str) -> str:
    """Redacts known secret patterns in `text` with structured `<REDACTED_*_N>` placeholders."""
    if not text:
        return text

    counter = 0
    seen: dict[str, str] = {}

    def alloc(prefix: str, secret_val: str) -> str:
        nonlocal counter
        existing = seen.get(secret_val)
        if existing is not None:
            return existing
        counter += 1
        placeholder = f"<REDACTED_{prefix}_{counter}>"
        seen[secret_val] = placeholder
        return placeholder

    out = text
    for prefix, pattern, mode in _RULES:
        if mode == "full":
            out = pattern.sub(lambda m, p=prefix: alloc(p, m.group(0)), out)
        elif mode == "bearer":
            def _sub_bearer(m: re.Match[str], p: str = prefix) -> str:
                tok = m.group(2)
                if _REDACTED_RE.match(tok):
                    return m.group(0)
                return f"{m.group(1)}{alloc(p, tok)}"

            out = pattern.sub(_sub_bearer, out)
        else:
            def _sub_inline(m: re.Match[str], p: str = prefix) -> str:
                val = m.group(2)
                if _REDACTED_RE.match(val) or val.startswith("$"):
                    return m.group(0)
                return f"{m.group(1)}{alloc(p, val)}"

            out = pattern.sub(_sub_inline, out)

    return out


def redact_object(value: Any, _parent_key: str | None = None) -> Any:
    """Recursively redacts secrets in dicts, lists, tuples, and strings."""
    if isinstance(value, str):
        if _parent_key and _SENSITIVE_KEY_RE.search(_parent_key):
            redacted = redact_text(value)
            if redacted != value:
                return redacted
            stripped = value.strip()
            if stripped and not _REDACTED_RE.match(stripped) and not stripped.startswith("$"):
                return "<REDACTED_SECRET_1>"
            return value
        return redact_text(value)
    if isinstance(value, dict):
        return {str(k): redact_object(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [redact_object(item) for item in value]
    if isinstance(value, tuple):
        return [redact_object(item) for item in value]
    return value
