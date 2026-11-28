"""A stdio read reports that the page is still loading after a bounded wait."""

from time import monotonic

import pytest
from conftest import BrowserSession, CallTool, text_content


@pytest.mark.parametrize("call_tool", ["wrapper"], indirect=True)
def test_read_reports_still_loading(call_tool: CallTool, browser_session: BrowserSession) -> None:
    browser_session.open_page(browser_session.loading_url)
    try:
        browser_session.driver.execute_script("startLoadingRequest()")
        assert browser_session.loading_request_entered.wait(2), "The request never reached the fixture server"

        start = monotonic()
        reply = call_tool("cobrowser_read", {"selector": "#loading-content"})
        elapsed = monotonic() - start
        text = text_content(reply)

        assert not reply.isError, text
        assert "Visible loading fixture content" in text, text
        assert text.count("Page still loading; content may be incomplete.") == 1, (
            f"Expected one loading notice after a bounded wait. Reply in {elapsed:.2f}s: {text}"
        )
        assert 2.5 <= elapsed <= 4.5, f"Read took {elapsed:.2f}s"
    finally:
        browser_session.open_page(browser_session.plain_url)
