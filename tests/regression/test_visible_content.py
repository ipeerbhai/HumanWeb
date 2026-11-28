"""R6 and R7: replies contain visible content only, and field values are withheld."""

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


@dataclass(frozen=True)
class Call:
    tool: str
    arguments: JsonObject = field(default_factory=dict)
    shows_container_text: bool = False
    no_geometry: bool = False
    top_only: bool = False


CALLS = {
    "read-container": Call("read", {"selector": CONTAINER}, shows_container_text=True),
    "section-container": Call("page_section", {"selector": CONTAINER}, shows_container_text=True),
    "section-fields-map": Call("page_section", {"selector": FIELDS, "fields": {"value": "input@value"}}),
    "query-inputs": Call("query_all", {"selector": f"{FIELDS} input"}),
    "query-script": Call("query_all", {"selector": f"{CONTAINER} script"}, no_geometry=True),
    "query-style": Call("query_all", {"selector": f"{CONTAINER} style"}, no_geometry=True),
    "structure": Call("page_structure", shows_container_text=True),
    "identity": Call("page_identity", top_only=True),
    "page-info": Call("get_page_info", top_only=True),
    "suggestions": Call("read", {"selector": "input#record-entry"}, top_only=True),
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
    where = "framed" if framed else "top"
    returned = _returned_markers(reply)
    assert not returned, f"cobrowser_{call.tool} ({name}, {where}) returned field or markup text {returned}: {text[:600]}"
    if call.shows_container_text:
        assert VISIBLE in text, f"cobrowser_{call.tool} ({name}, {where}) lacks the visible text: {text[:600]}"


@pytest.mark.parametrize(("selector", "framed"), FIELD_READS)
def test_field_value_read_withholds_value(browser_session: BrowserSession, selector: str, framed: bool) -> None:
    _open_records(browser_session, framed)
    reply = HttpTools(browser_session.web)(
        "cobrowser_read", {"selector": selector, "property": "value", "timeout": NO_GEOMETRY_TIMEOUT},
    )
    returned = _returned_markers(reply)
    where = "framed" if framed else "top"
    assert not returned, f"cobrowser_read value of {selector} ({where}) returned {returned}: {text_content(reply)[:600]}"


@pytest.mark.parametrize(("tool", "selector"), [
    ("page_html", FIELDS),
    ("page_html", CONTAINER),
    ("read", f"{CONTAINER} script"),
], ids=["html-fields", "html-container", "read-script"])
def test_markup_reply_withholds_content(
    call_tool: CallTool, browser_session: BrowserSession, tool: str, selector: str,
) -> None:
    _open_records(browser_session, False)
    arguments: JsonObject = {"selector": selector}
    if selector.endswith("script") and isinstance(call_tool, HttpTools):
        arguments["timeout"] = NO_GEOMETRY_TIMEOUT
    reply = call_tool(f"cobrowser_{tool}", arguments)
    text = text_content(reply)
    returned = _returned_markers(reply)
    assert not returned, f"cobrowser_{tool} on {selector} returned field or markup text {returned}: {text[:600]}"
    assert WITHHELD_PHRASE in text, f"cobrowser_{tool} on {selector} does not say {WITHHELD_PHRASE!r}: {text[:600]}"
