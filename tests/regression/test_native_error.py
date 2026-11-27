"""R4: native-control errors remain visible through the MCP result."""
from conftest import BrowserSession, CallTool, text_content


def test_native_permission_error_keeps_its_reason(
    call_tool: CallTool, browser_session: BrowserSession,
) -> None:
    browser_session.open_page(browser_session.plain_url)
    reply = call_tool("cobrowser_native_hotkey", {"keys": ["shift", "f10"]})
    text = text_content(reply)
    assert reply.isError and "Native control not enabled" in text and "Unknown error" not in text, (
        f"Expected the tool error to retain its permission reason: isError={reply.isError}, reply={text[:600]!r}"
    )
