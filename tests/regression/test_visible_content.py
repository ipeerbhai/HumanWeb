"""R6 and R7: replies contain visible content only, and field values are withheld."""

import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field

import pytest
from conftest import BrowserSession, CallTool, HttpTools, JsonObject, text_content
from mcp import types
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

VISIBLE = "Records index"
SCRIPT_TEXT = "Quartz lantern 4417"
STYLE_TEXT = "Amber trellis 5203"
HIDDEN_VALUE = "Copper meadow 6681"
PASSWORD_VALUE = "Slate harbor 7924"
WITHHELD_MARKERS = (SCRIPT_TEXT, STYLE_TEXT, HIDDEN_VALUE, PASSWORD_VALUE)
WITHHELD_PHRASE = "Content withheld."
CONTAINER = "#fixture-records"
FIELDS = "#record-fields"
# Elements with no geometry make a read wait about 3 s before it answers.
NO_GEOMETRY_TIMEOUT = 5
TABLE_CELL = "Birch"


def _result(text: str) -> JsonObject:
    return json.loads(text)["result"]


def _three_input_types(text: str) -> bool:
    return set(re.findall(r'type\W{1,4}(hidden|password|text)\b', text)) == {"hidden", "password", "text"}


def _three_items(text: str) -> bool:
    if text.startswith("{"):
        return len(_result(text).get("items", [])) == 3
    return re.search(r"^Extracted 3 items", text, re.MULTILINE) is not None


def _one_element(text: str) -> bool:
    if text.startswith("{"):
        return len(_result(text).get("elements", [])) == 1
    return re.search(r"^Found 1 elements", text, re.MULTILINE) is not None


def _names_text_input(text: str) -> bool:
    return re.search(r'input\[type=\\?"text\\?"\]', text) is not None


def _fields_still_listed(text: str) -> bool:
    return all(re.search(rf'type=\\?"{kind}\\?"', text) for kind in ("hidden", "password"))


def _container_markup_kept(text: str) -> bool:
    return VISIBLE in text and TABLE_CELL in text


@dataclass(frozen=True)
class Call:
    tool: str
    arguments: JsonObject = field(default_factory=dict)
    shows_container_text: bool = False
    no_geometry: bool = False
    top_only: bool = False
    may_fail: bool = False
    # A positive check that the reply still carries what the call asked for.
    expected: Callable[[str], bool] | None = None


CALLS = {
    "read-container": Call("read", {"selector": CONTAINER}, shows_container_text=True),
    "section-container": Call("page_section", {"selector": CONTAINER}, shows_container_text=True),
    "section-fields-map": Call(
        "page_section", {"selector": FIELDS, "fields": {"value": "input@value"}}, expected=_three_items,
    ),
    "query-inputs": Call("query_all", {"selector": f"{FIELDS} input"}, expected=_three_input_types),
    "query-script": Call("query_all", {"selector": f"{CONTAINER} script"}, no_geometry=True, expected=_one_element),
    "query-style": Call("query_all", {"selector": f"{CONTAINER} style"}, no_geometry=True, expected=_one_element),
    "structure": Call("page_structure", shows_container_text=True),
    "identity": Call("page_identity", top_only=True),
    "page-info": Call("get_page_info", top_only=True),
    # Matches nothing, so the reply is an error that carries suggestions; it waits for geometry first.
    "suggestions": Call(
        "read", {"selector": "input#record-entry"},
        no_geometry=True, top_only=True, may_fail=True, expected=_names_text_input,
    ),
}
SWEEP = [
    pytest.param(name, framed, id=f"{'framed' if framed else 'top'}-{name}")
    for framed in (False, True)
    for name, call in CALLS.items()
    if not (framed and call.top_only)
]
FIELD_READS = [
    pytest.param(selector, framed, id=f"{'framed' if framed else 'top'}-{kind}")
    for framed in (False, True)
    for kind, selector in (("hidden", f"{FIELDS} input[type=hidden]"), ("password", f"{FIELDS} input[type=password]"))
]


def _open_records(browser: BrowserSession, framed: bool) -> None:
    browser.open_page(browser.framed_records_url if framed else browser.records_url)
    if framed:
        browser.driver.switch_to.frame(browser.driver.find_element(By.ID, "content-frame"))
    try:
        WebDriverWait(browser.driver, 10).until(
            lambda driver: driver.execute_script("return document.readyState === 'complete'")
            and driver.find_element(By.CSS_SELECTOR, f"{CONTAINER} h1").text == VISIBLE,
            "The records document did not finish loading",
        )
    finally:
        browser.driver.switch_to.default_content()


def _reply_text(reply: types.CallToolResult) -> str:
    # Covers text items, JSON bodies and any structured content alike.
    return reply.model_dump_json()


def _returned_markers(reply: types.CallToolResult) -> list[str]:
    content = _reply_text(reply)
    return [marker for marker in WITHHELD_MARKERS if marker in content]


@pytest.mark.parametrize(("name", "framed"), SWEEP)
def test_replies_contain_visible_content_only(
    call_tool: CallTool, browser_session: BrowserSession, name: str, framed: bool,
) -> None:
    call = CALLS[name]
    _open_records(browser_session, framed)
    arguments = dict(call.arguments)
    if call.no_geometry and isinstance(call_tool, HttpTools):
        arguments["timeout"] = NO_GEOMETRY_TIMEOUT
    reply = call_tool(f"cobrowser_{call.tool}", arguments)
    text = text_content(reply)
    label = f"cobrowser_{call.tool} ({name}, {'framed' if framed else 'top'})"
    if not call.may_fail:
        assert not reply.isError, f"{label} failed: {text[:600]}"
    returned = _returned_markers(reply)
    assert not returned, f"{label} returned field or markup text {returned}: {text[:600]}"
    if call.shows_container_text:
        assert VISIBLE in text, f"{label} lacks the visible text: {text[:600]}"
    if call.expected is not None:
        assert call.expected(text), f"{label} lacks the expected {call.expected.__name__}: {text[:600]}"


@pytest.mark.parametrize(("selector", "framed"), FIELD_READS)
def test_field_value_read_withholds_value(browser_session: BrowserSession, selector: str, framed: bool) -> None:
    _open_records(browser_session, framed)
    reply = HttpTools(browser_session.web)(
        "cobrowser_read", {"selector": selector, "property": "value", "timeout": NO_GEOMETRY_TIMEOUT},
    )
    text = text_content(reply)
    where = "framed" if framed else "top"
    assert "timed out" not in text.lower(), f"cobrowser_read value of {selector} ({where}) timed out: {text[:600]}"
    returned = _returned_markers(reply)
    assert not returned, f"cobrowser_read value of {selector} ({where}) returned {returned}: {text[:600]}"


@pytest.mark.parametrize(("tool", "selector", "framed", "expected"), [
    ("page_html", FIELDS, False, _fields_still_listed),
    ("page_html", CONTAINER, False, _container_markup_kept),
    ("read", f"{CONTAINER} script", False, None),
    ("page_html", CONTAINER, True, _container_markup_kept),
], ids=["html-fields", "html-container", "read-script", "framed-html-container"])
def test_markup_reply_withholds_content(
    call_tool: CallTool, browser_session: BrowserSession, tool: str, selector: str, framed: bool,
    expected: Callable[[str], bool] | None,
) -> None:
    _open_records(browser_session, framed)
    arguments: JsonObject = {"selector": selector}
    if selector.endswith("script") and isinstance(call_tool, HttpTools):
        arguments["timeout"] = NO_GEOMETRY_TIMEOUT
    reply = call_tool(f"cobrowser_{tool}", arguments)
    text = text_content(reply)
    returned = _returned_markers(reply)
    assert not returned, f"cobrowser_{tool} on {selector} returned field or markup text {returned}: {text[:600]}"
    if expected is not None:
        assert expected(text), f"cobrowser_{tool} on {selector} lacks the expected {expected.__name__}: {text[:600]}"
    said = text.count(WITHHELD_PHRASE)
    assert said == 1, f"cobrowser_{tool} on {selector} says {WITHHELD_PHRASE!r} {said} times: {text[:600]}"
