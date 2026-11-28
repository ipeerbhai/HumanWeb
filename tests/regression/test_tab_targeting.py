"""R5: tab routing for reads and actions, and errors for unknown tabs."""

import json
import re
from collections.abc import Iterator
from dataclasses import dataclass
from time import monotonic

import pytest
from conftest import BrowserSession, CallTool, JsonObject, text_content
from selenium.webdriver.common.by import By

TAB_A = "Fixture Tab Alpha"
TAB_B = "Fixture Tab Bravo"
HEADING = "#tab-heading"
BUTTON = "#tab-select"
STATUS = "#tab-status"
UNSELECTED = "No record selected"
WITHHELD_PHRASE = "Content withheld."
SELECTED = "Record selected"


@dataclass(frozen=True)
class Tab:
    id: int
    url: str
    active: bool


@dataclass(frozen=True)
class TabPair:
    front_handle: str
    back_handle: str
    front_id: int
    back_id: int


def _list_tabs(call_tool: CallTool) -> list[Tab]:
    reply = call_tool("cobrowser_tab_list", {})
    text = text_content(reply)
    assert not reply.isError, text
    if text.startswith("{"):
        return [Tab(tab["tab_id"], tab["url"], tab["active"]) for tab in json.loads(text)["tabs"]]
    assert text.startswith("Open tabs ("), text
    entries = re.findall(r"^  tab_id=(\d+)([^\n]*?) — [^\n]*\n    (.+)$", text, re.MULTILINE)
    return [
        Tab(int(identifier), url, "[active]" in flags)
        for identifier, flags, url in entries
    ]


def _assert_front_unchanged(call_tool: CallTool, pair: TabPair, after: str) -> None:
    active = [tab.id for tab in _list_tabs(call_tool) if tab.active]
    assert active == [pair.front_id], f"After {after} the active tab is {active}, expected tab A {pair.front_id}"


@pytest.fixture
def two_tabs(browser_session: BrowserSession, call_tool: CallTool) -> Iterator[TabPair]:
    driver = browser_session.driver
    front = driver.current_window_handle
    original_tabs = set(driver.window_handles)
    try:
        browser_session.open_page(browser_session.tab_a_url)
        driver.switch_to.new_window("tab")
        back = driver.current_window_handle
        browser_session.open_page(browser_session.tab_b_url)
        driver.switch_to.window(front)

        tabs = _list_tabs(call_tool)
        tab_a = [tab for tab in tabs if tab.url == browser_session.tab_a_url]
        tab_b = [tab for tab in tabs if tab.url == browser_session.tab_b_url]
        assert len(tab_a) == len(tab_b) == 1, tabs
        assert tab_a[0].active and not tab_b[0].active, tabs
        yield TabPair(front, back, tab_a[0].id, tab_b[0].id)
    finally:
        for handle in set(driver.window_handles) - original_tabs:
            driver.switch_to.window(handle)
            driver.close()
        driver.switch_to.window(front)


@pytest.mark.parametrize("tool", ["read", "query_all", "get_page_info"])
def test_read_guard_targets_background_tab(call_tool: CallTool, two_tabs: TabPair, tool: str) -> None:
    arguments: JsonObject = {"tab_id": two_tabs.back_id}
    if tool != "get_page_info":
        arguments["selector"] = HEADING
    reply = call_tool(f"cobrowser_{tool}", arguments)
    _assert_front_unchanged(call_tool, two_tabs, f"cobrowser_{tool}")
    text = text_content(reply)
    assert not reply.isError and TAB_B in text and TAB_A not in text, text[:600]


def test_click_changes_only_background_tab(
    call_tool: CallTool, browser_session: BrowserSession, two_tabs: TabPair,
) -> None:
    driver = browser_session.driver
    assert driver.find_element(By.CSS_SELECTOR, STATUS).text == UNSELECTED
    reply = call_tool("cobrowser_click", {"selector": BUTTON, "tab_id": two_tabs.back_id})
    assert not reply.isError, text_content(reply)
    _assert_front_unchanged(call_tool, two_tabs, "cobrowser_click")

    driver.switch_to.window(two_tabs.back_handle)
    assert driver.find_element(By.CSS_SELECTOR, STATUS).text == SELECTED
    driver.switch_to.window(two_tabs.front_handle)
    assert driver.find_element(By.CSS_SELECTOR, STATUS).text == UNSELECTED


def test_scroll_changes_only_background_tab(
    call_tool: CallTool, browser_session: BrowserSession, two_tabs: TabPair,
) -> None:
    driver = browser_session.driver
    assert driver.execute_script("return window.scrollY") == 0
    reply = call_tool("cobrowser_scroll", {"direction": "down", "amount": 400, "tab_id": two_tabs.back_id})
    assert not reply.isError, text_content(reply)
    _assert_front_unchanged(call_tool, two_tabs, "cobrowser_scroll")

    driver.switch_to.window(two_tabs.back_handle)
    assert driver.execute_script("return window.scrollY") > 0
    driver.switch_to.window(two_tabs.front_handle)
    assert driver.execute_script("return window.scrollY") == 0


@pytest.mark.parametrize(("tool", "arguments"), [
    ("read", {"selector": HEADING}),
    ("click", {"selector": BUTTON}),
    ("page_structure", {}),
    ("scroll", {"direction": "down", "amount": 400}),
], ids=["read", "click", "page_structure", "scroll"])
def test_unknown_tab_returns_clear_error(
    call_tool: CallTool, browser_session: BrowserSession, tool: str, arguments: JsonObject,
) -> None:
    browser_session.open_page(browser_session.tab_a_url)
    tabs = _list_tabs(call_tool)
    assert any(tab.url == browser_session.tab_a_url and tab.active for tab in tabs), tabs
    missing_id = max(tab.id for tab in tabs) + 1_000

    start = monotonic()
    reply = call_tool(f"cobrowser_{tool}", {**arguments, "tab_id": missing_id})
    elapsed = monotonic() - start
    text = text_content(reply)
    message = f"Expected unknown tab {missing_id}, got isError={reply.isError} in {elapsed:.2f}s: {text}"
    assert reply.isError, message
    assert all(block.type == "text" for block in reply.content), message
    assert all(value not in text for value in (TAB_A, UNSELECTED, SELECTED)), message
    assert browser_session.driver.find_element(By.CSS_SELECTOR, STATUS).text == UNSELECTED
    named_id = re.search(rf"\b{missing_id}\b", text) is not None
    not_found = re.search(r"\b(?:not found|does not exist|no such|unknown|invalid)\b", text, re.IGNORECASE)
    # A not-found error about a selector or a frame says nothing about the tab.
    missing_tab = not_found and not re.search(r"\b(?:selector|frame)s?\b", text, re.IGNORECASE)
    prompt = tool != "read" or elapsed < 2
    assert (named_id or missing_tab) and prompt, message


@pytest.mark.parametrize("tool", ["page_identity", "page_structure", "page_section", "page_html"])
def test_page_read_targets_background_tab(call_tool: CallTool, two_tabs: TabPair, tool: str) -> None:
    arguments: JsonObject = {"tab_id": two_tabs.back_id}
    if tool in ("page_section", "page_html"):
        arguments["selector"] = HEADING
    reply = call_tool(f"cobrowser_{tool}", arguments)
    _assert_front_unchanged(call_tool, two_tabs, f"cobrowser_{tool}")
    text = text_content(reply)
    found = [marker for marker in (TAB_A, TAB_B) if marker in text]
    assert not reply.isError and found == [TAB_B], (
        f"cobrowser_{tool} with tab B's id returned markers {found}: {text[:600]}"
    )
    # Nothing on the shared heading is withheld.
    assert WITHHELD_PHRASE not in text, f"cobrowser_{tool} on {HEADING} withheld content: {text[:600]}"


def test_screenshot_refuses_background_tab(call_tool: CallTool, two_tabs: TabPair) -> None:
    front = call_tool("cobrowser_screenshot", {"tab_id": two_tabs.front_id})
    assert not front.isError and any(block.type == "image" for block in front.content), (
        f"Screenshot of front tab A returned isError={front.isError}: {text_content(front)[:600]}"
    )

    reply = call_tool("cobrowser_screenshot", {"tab_id": two_tabs.back_id})
    _assert_front_unchanged(call_tool, two_tabs, "cobrowser_screenshot")
    text = text_content(reply)
    kinds = [block.type for block in reply.content]
    message = f"Screenshot of tab B returned isError={reply.isError}, items {kinds}: {text[:600]}"
    assert reply.isError, message
    assert re.search(r"\bnot\b[^\n]*\b(?:in front|front|active|foreground)\b", text, re.IGNORECASE), message
    assert all(block.type != "image" for block in reply.content), message
