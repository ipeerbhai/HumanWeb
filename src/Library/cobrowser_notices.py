"""User-visible notices shared by the HTTP and stdio tool routes."""

from collections.abc import Mapping


def format_reply_notices(result: Mapping[str, object], *, include_withheld: bool = True) -> str:
    """Format the notice flags carried by a browser command result."""
    notices = []
    if include_withheld and result.get("withheld") is True:
        notices.append("Content withheld.")
    if result.get("loading") is True:
        notices.append("Page still loading; content may be incomplete.")
    return "\n".join(notices)
