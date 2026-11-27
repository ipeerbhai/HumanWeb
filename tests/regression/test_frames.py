"""R1: structure, selector reads, coordinate clicks, and container scrolling."""
from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from conftest import BrowserSession, CallTool, text_content
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

ENTRIES = ("Fixture entry Alpha", "Fixture entry Beta", "Fixture entry Gamma")
TARGET_SELECTOR = "#inner-target"
TARGET_POINT = {"x": 120, "y": 96}


@pytest.fixture(params=[True, False], ids=["cross-origin", "top-level"])
def framed(request: pytest.FixtureRequest, browser_session: BrowserSession) -> bool:
    browser_session.open_page(browser_session.outer_url if request.param else browser_session.inner_url)
    with content_document(browser_session, request.param):
        assert browser_session.driver.find_element(By.CSS_SELECTOR, TARGET_SELECTOR).text == ENTRIES[1]
    return request.param


@contextmanager
def content_document(session: BrowserSession, framed: bool) -> Iterator[None]:
    if framed:
        session.driver.switch_to.frame(session.driver.find_element(By.ID, "content-frame"))
    try:
        yield
    finally:
        session.driver.switch_to.default_content()


@pytest.mark.usefixtures("framed")
def test_structure_includes_entries(call_tool: CallTool) -> None:
    reply = call_tool("cobrowser_page_structure", {})
    text = text_content(reply)
    missing = [entry for entry in ENTRIES if entry not in text]
    assert not reply.isError and not missing, f"Missing page entries {missing}. Reply: {text[:600]}"


@pytest.mark.usefixtures("framed")
def test_read_finds_inner_selector(call_tool: CallTool) -> None:
    reply = call_tool("cobrowser_read", {"selector": TARGET_SELECTOR})
    text = text_content(reply)
    assert not reply.isError and ENTRIES[1] in text, f"Selector did not find the inner entry: {text[:600]}"


def test_coordinate_click_selects_entry(
    call_tool: CallTool, browser_session: BrowserSession, framed: bool,
) -> None:
    reply = call_tool("cobrowser_click", TARGET_POINT)
    with content_document(browser_session, framed):
        selected = browser_session.driver.find_element(By.ID, "selection-status").text
    assert not reply.isError and selected == ENTRIES[1], (
        f"Inner selection is {selected!r}. Reply: {text_content(reply)[:600]}"
    )


def test_scroll_moves_content_container(
    call_tool: CallTool, browser_session: BrowserSession, framed: bool,
) -> None:
    driver = browser_session.driver
    with content_document(browser_session, framed):
        assert driver.execute_script("return document.querySelector('main').scrollTop") == 0
        assert driver.execute_script("return document.documentElement.scrollHeight === innerHeight")
    reply = call_tool("cobrowser_scroll", {"direction": "down", "amount": 400})
    with content_document(browser_session, framed):
        assert not reply.isError, text_content(reply)
        WebDriverWait(driver, 2).until(
            lambda browser: browser.execute_script("return document.querySelector('main').scrollTop") > 0,
            "The inner scrolling container stayed at scrollTop 0",
        )
