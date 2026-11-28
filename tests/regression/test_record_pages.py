"""R8 and R9: table text, open regions, and page-owned controls."""

import json
import re

import pytest
from conftest import BrowserSession, CallTool, HttpTools, text_content
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

TABLE = (
    ("Record", "Period", "Mark"),
    ("Birch", "Winter", "81"),
    ("Cedar", "Spring", "92"),
    ("Maple", "Summer", "76"),
)
PANEL = ("#record-details", "Record details panel", "The selected record is Birch.")
DIALOG = ("#record-summary", "Term summary dialog", "The current term is Winter.")


@pytest.mark.parametrize(("tool", "selector", "key"), [
    ("read", "#records-table", "value"),
    ("page_section", "#records-grid", "text"),
], ids=["read", "page_section"])
def test_table_text_preserves_rows_and_cells(
    call_tool: CallTool, browser_session: BrowserSession, tool: str, selector: str, key: str,
) -> None:
    browser_session.open_page(browser_session.records_url)
    reply = call_tool(f"cobrowser_{tool}", {"selector": selector})
    text = text_content(reply)
    assert not reply.isError, text

    if isinstance(call_tool, HttpTools):
        table_text = json.loads(text)["result"][key]
    else:
        assert "\n\nResult: " not in text, f"Expected readable table text, got a JSON dump: {text}"
        # The wrapper's heading wording is not specified; the table starts at the header row's line.
        lines = text.splitlines()
        start = next((number for number, line in enumerate(lines) if TABLE[0][0] in line), len(lines))
        table_text = "\n".join(lines[start:])

    rows = tuple(
        tuple(cell.strip() for cell in re.split(r"\t| \| ", line))
        for line in table_text.strip().splitlines() if line.strip()
    )
    assert rows == TABLE, f"Expected separable table rows and cells, got {table_text!r}"


def _region_selectors(structure: str, heading: str) -> list[str]:
    selectors = []
    if structure.startswith("{"):
        fields = json.loads(structure)["result"]
        for group in fields.values():
            if not isinstance(group, list):
                continue
            for entry in group:
                if isinstance(entry, dict) and entry.get("selector"):
                    labels = (entry.get(key) for key in ("label", "text", "heading", "title"))
                    if any(isinstance(label, str) and heading in label for label in labels):
                        selectors.append(entry["selector"])
        return selectors

    for line in structure.splitlines():
        label, arrow, selector = line.rpartition(" → ")
        if arrow and heading in label and selector.strip() not in ("", "?"):
            selectors.append(selector.strip())
    return selectors


@pytest.mark.parametrize(("region", "other"), [(PANEL, DIALOG), (DIALOG, PANEL)], ids=["panel", "dialog"])
def test_structure_locates_open_region(
    call_tool: CallTool, browser_session: BrowserSession, region: tuple[str, str, str], other: tuple[str, str, str],
) -> None:
    browser_session.open_page(browser_session.records_url)
    driver = browser_session.driver
    fixture_selector, heading, detail = region
    # The panel is created by the click; the dialog is in the document but not displayed.
    assert not any(element.is_displayed() for element in driver.find_elements(By.CSS_SELECTOR, fixture_selector))
    before = call_tool("cobrowser_page_structure", {})
    before_text = text_content(before)
    assert not before.isError and heading not in before_text, before_text

    clicked = call_tool("cobrowser_click", {"selector": "#open-record-details"})
    assert not clicked.isError, text_content(clicked)
    WebDriverWait(driver, 2).until(
        lambda page: page.find_element(By.CSS_SELECTOR, fixture_selector).is_displayed(),
        f"Fixture did not open {heading}",
    )
    after = call_tool("cobrowser_page_structure", {})
    after_text = text_content(after)
    assert not after.isError, after_text
    assert heading in after_text, f"Open region missing from page structure: {heading}"

    selectors = _region_selectors(after_text, heading)
    assert selectors, f"Page structure did not report a selector for {heading}"
    for selector in dict.fromkeys(selectors):
        reply = call_tool("cobrowser_read", {"selector": selector})
        text = text_content(reply)
        if not reply.isError and heading in text and detail in text and other[2] not in text:
            break
    else:
        pytest.fail(f"No reported selector read the {heading} region: {selectors!r}")


def test_structure_excludes_addon_control(call_tool: CallTool, browser_session: BrowserSession) -> None:
    browser_session.open_page(browser_session.tab_b_url)
    control = browser_session.driver.find_element(By.ID, "cobrowser-resume-btn")
    assert control.get_attribute("textContent") == "Resume Automation"

    reply = call_tool("cobrowser_page_structure", {})
    text = text_content(reply)
    assert not reply.isError and "Select record" in text, text
    assert "cobrowser-resume-btn" not in text and "Resume Automation" not in text, (
        "Page structure listed the add-on's Resume Automation control"
    )
