"""R1: structure, selector reads, coordinate clicks, and container scrolling."""
import json
import re
from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from conftest import BrowserSession, CallTool, text_content
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

ENTRIES = ("Fixture entry Alpha", "Fixture entry Beta", "Fixture entry Gamma")
TARGET_SELECTOR = "#inner-target"
TARGET_POINT = {"x": 120, "y": 96}
FRAME_TOP = 80


@pytest.fixture(params=[True, False], ids=["cross-origin", "top-level"])
def framed(request: pytest.FixtureRequest, browser_session: BrowserSession) -> bool:
    browser_session.open_page(browser_session.outer_url if request.param else browser_session.inner_url)
    with content_document(browser_session, request.param):
        WebDriverWait(browser_session.driver, 10).until(
            lambda driver: driver.execute_script("return document.readyState === 'complete'")
            and driver.find_element(By.CSS_SELECTOR, TARGET_SELECTOR).text == ENTRIES[1],
            "The fixture document did not finish loading",
        )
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
    assert not reply.isError, text[:600]
    wrapper_prefix = f"Text content from {TARGET_SELECTOR}:\n\n"
    if text.startswith(wrapper_prefix):
        value = text.removeprefix(wrapper_prefix)
    else:
        header, separator, body = text.partition("\n\nResult: ")
        if separator:
            assert header == f"Read from {TARGET_SELECTOR}", text[:600]
        try:
            payload = json.loads(body if separator else text)
        except json.JSONDecodeError:
            pytest.fail(f"Expected a successful selector read: {text[:600]}", pytrace=False)
        assert payload.get("success") is True, text[:600]
        result = payload if separator else payload.get("result", {})
        assert result.get("success") is True, text[:600]
        value = result.get("value")
    assert value == ENTRIES[1], f"Expected the element's own text, got {value!r}"


@pytest.mark.usefixtures("framed")
def test_xpath_query_preserves_unusual_ids_and_reusable_locators(call_tool: CallTool) -> None:
    entries = (*ENTRIES, "Fixture entry Delta")
    reply = call_tool("cobrowser_query_all", {"xpath": "//nav[@aria-label='Fixture entry list']/button"})
    text = text_content(reply)
    assert not reply.isError, text
    if text.startswith("{"):
        query = json.loads(text)["result"]
        assert query["count"] == query["total"] == len(entries), text
        names = [element["text"] for element in query["elements"]]
        locator = query["elements"][0]["xpath"]
    else:
        assert text.startswith(f"Found {len(entries)} elements (of {len(entries)} total matching"), text
        names = re.findall(r'^\[\d+\] <button[^>]*> "([^"]+)"$', text, re.MULTILINE)
        xpath_line = re.search(r"^    xpath: (.+)$", text, re.MULTILINE)
        assert xpath_line is not None, text
        locator = xpath_line[1]
    assert names == list(entries), text

    read = call_tool("cobrowser_read", {"xpath": locator})
    text = text_content(read)
    assert not read.isError, text
    readable_prefix = f"Text content from {locator}:\n\n"
    if text.startswith(readable_prefix):
        assert text.removeprefix(readable_prefix) == entries[0], text
    else:
        _, separator, body = text.partition("\n\nResult: ")
        value = json.loads(body if separator else text)
        result = value if separator else value["result"]
        assert result["success"] is True and result["value"] == entries[0], text


def test_coordinate_click_selects_entry(
    call_tool: CallTool, browser_session: BrowserSession, framed: bool,
) -> None:
    point = {**TARGET_POINT, "y": TARGET_POINT["y"] + (FRAME_TOP if framed else 0)}
    if framed:
        frame = browser_session.driver.find_element(By.ID, "content-frame")
        assert frame.rect["y"] == FRAME_TOP
        assert frame.get_dom_attribute("src") is None
    reply = call_tool("cobrowser_click", point)
    with content_document(browser_session, framed):
        status = browser_session.driver.find_element(By.ID, "selection-status")
        selected = status.text
        click_count = status.get_dom_attribute("data-click-count")
    assert not reply.isError and selected == ENTRIES[1] and click_count == "1", (
        f"Inner selection is {selected!r} after {click_count} clicks. Reply: {text_content(reply)[:600]}"
    )


def test_scroll_moves_content_container(
    call_tool: CallTool, browser_session: BrowserSession, framed: bool,
) -> None:
    driver = browser_session.driver
    with content_document(browser_session, framed):
        driver.execute_script("document.querySelector('main').scrollTop = 0")
        assert driver.execute_script("return document.querySelector('main').scrollTop") == 0
        assert driver.execute_script("return document.documentElement.scrollHeight === innerHeight")
    reply = call_tool("cobrowser_scroll", {"direction": "down", "amount": 400})
    with content_document(browser_session, framed):
        assert not reply.isError, text_content(reply)
        WebDriverWait(driver, 2).until(
            lambda browser: browser.execute_script("return document.querySelector('main').scrollTop") > 0,
            "The inner scrolling container stayed at scrollTop 0",
        )


@pytest.mark.parametrize("in_frame", [False, True], ids=["top-level", "cross-origin"])
def test_click_reports_the_new_tab(call_tool: CallTool, browser_session: BrowserSession, in_frame: bool) -> None:
    driver = browser_session.driver
    original_url = browser_session.outer_url if in_frame else browser_session.plain_url
    expected_url = browser_session.plain_url if in_frame else browser_session.inner_url
    browser_session.open_page(original_url)
    with content_document(browser_session, in_frame):
        link = WebDriverWait(driver, 10).until(lambda browser: browser.find_element(By.ID, "new-tab-link"))
        assert link.get_attribute("href") == expected_url

    original_tab = driver.current_window_handle
    original_tabs = set(driver.window_handles)
    try:
        reply = call_tool("cobrowser_click", {"selector": "#new-tab-link"})
        text = text_content(reply)
        assert not reply.isError, text
        if text.startswith("{"):
            result = json.loads(text)["result"]
        else:
            _, separator, body = text.partition("\n\nResult: ")
            assert separator, text
            result = json.loads(body)
        assert result.get("new_tab") is True, text
        assert type(result.get("tab_id")) is int and result["tab_id"] > 0, text
        assert result.get("url") == expected_url, text

        new_tabs = WebDriverWait(driver, 5).until(lambda browser: set(browser.window_handles) - original_tabs)
        assert len(new_tabs) == 1, new_tabs
        driver.switch_to.window(next(iter(new_tabs)))
        WebDriverWait(driver, 5).until(lambda browser: browser.current_url == expected_url)
        actual_url = driver.current_url
        listing = call_tool("cobrowser_tab_list", {})
        tabs_text = text_content(listing)
        assert not listing.isError, tabs_text
        if tabs_text.startswith("{"):
            tabs = [(tab["tab_id"], tab["url"]) for tab in json.loads(tabs_text)["tabs"]]
        else:
            tabs = [(int(identifier), url) for identifier, url in re.findall(
                r"^  tab_id=(\d+).*\n    (.+)$", tabs_text, re.MULTILINE,
            )]
        assert [identifier for identifier, url in tabs if url == actual_url] == [result["tab_id"]], tabs_text
        driver.switch_to.window(original_tab)
        assert driver.current_url == original_url
        assert set(driver.window_handles) - original_tabs == new_tabs
    finally:
        for handle in set(driver.window_handles) - original_tabs:
            driver.switch_to.window(handle)
            driver.close()
        driver.switch_to.window(original_tab)
