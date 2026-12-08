"""Approved E2Es #9 and #10 through HTTP MCP and the real Firefox extension."""

import asyncio
import json
from urllib.parse import urljoin

from conftest import BrowserSession, CallTool, HttpTools, JsonObject, _rpc_result, text_content
from mcp import types
from selenium.webdriver.common.by import By

from src.Library import cobrowser_mcp_server


def test_e2e_9_discovery_and_legacy_page_info(browser_session: BrowserSession) -> None:
    client = HttpTools(browser_session.web)
    response = client.web.post("/mcp", headers=client.headers, json={
        "jsonrpc": "2.0",
        "id": next(client.ids),
        "method": "tools/list",
    })
    tools = {
        entry["name"]: entry["inputSchema"]["properties"]
        for entry in _rpc_result(response)["tools"]
    }
    assert "tab_id" not in tools["cobrowser_tab_list"]
    assert "agent_id" not in tools["cobrowser_tab_list"]
    assert "tab_id" not in tools["cobrowser_tab_new"]
    assert "claim" in tools["cobrowser_tab_new"]["agent_id"]["description"]
    assert tools["cobrowser_tab_close"]["tab_id"]["description"] == "The tab ID to close (from cobrowser_tab_list)"
    assert "release" in tools["cobrowser_tab_release"]["tab_id"]["description"]
    for tool in ("click", "type", "read", "native_click", "native_move"):
        index = tools[f"cobrowser_{tool}"]["index"]
        assert (index["type"], index["minimum"]) == ("integer", 0), tool
    limit = tools["cobrowser_query_all"]["limit"]
    assert (limit["type"], limit["minimum"], limit["maximum"]) == ("integer", 1, 50)
    assert tools["cobrowser_request_human"]["reason"]["enum"] == [
        "captcha", "login", "payment", "verification", "other",
    ]
    assert tools["cobrowser_click"]["x"]["type"] == "number"
    assert tools["cobrowser_click"]["y"]["type"] == "number"
    assert tools["cobrowser_scroll"]["amount"]["type"] == "number"
    assert tools["cobrowser_delay"]["seconds"]["type"] == "number"
    assert "cobrowser_get_page_info" not in tools

    browser_session.open_page(browser_session.tab_a_url)
    legacy = _successful_payload(client("cobrowser_get_page_info", {}))
    assert legacy["result"]["metadata"]["url"] == browser_session.tab_a_url
    assert legacy["result"]["metadata"]["title"] == "Fixture Tab Alpha"
    missing = client("cobrowser_read", {"selector": "#zzzzzzzzzzzzzzzzzzzz"})
    assert missing.isError
    failure = json.loads(text_content(missing))["result"]
    assert failure["suggestions"] == []
    assert "cobrowser_page_structure" in tools
    assert "cobrowser_page_structure" in failure["hint"]
    assert "cobrowser_get_page_info" not in failure["hint"]


def test_e2e_10_tab_ownership_through_dispatch(browser_session: BrowserSession) -> None:
    owner = "phase3-agent-a"
    other = "phase3-agent-b"
    a = HttpTools(browser_session.web)
    b = HttpTools(browser_session.web)
    browser_session.open_page(browser_session.tab_a_url)
    listed = _successful_payload(a("cobrowser_tab_list", {}))
    [tab] = [item for item in listed["tabs"] if item["url"] == browser_session.tab_a_url and item["active"]]
    tab_id = tab["tab_id"]
    claim = {"tab_id": tab_id, "agent_id": owner}
    assert _successful_payload(a("cobrowser_tab_claim", claim))["agent_id"] == owner
    try:
        _successful_payload(a("cobrowser_read", {**claim, "selector": "#tab-heading"}))
        click = {"selector": "#tab-select", "agent_id": other}
        _assert_refused(b("cobrowser_click", {**click, "tab_id": tab_id}), owner)
        _assert_refused(b("cobrowser_click", click), owner)
        _assert_refused(b("cobrowser_native_click", {"x": 1.5, "y": 2.5, "agent_id": other}), owner)
        _assert_refused(b("cobrowser_tab_close", {"tab_id": tab_id, "agent_id": other}), owner)
        _assert_refused(b("cobrowser_tab_release", {"tab_id": tab_id, "agent_id": other}), owner)
        still_claimed = _successful_payload(b("cobrowser_tab_list", {}))["tabs"]
        assert next(item for item in still_claimed if item["tab_id"] == tab_id)["claimed_by"] == owner
        assert browser_session.driver.find_element(By.ID, "tab-status").text == "No record selected"
    finally:
        _successful_payload(a("cobrowser_tab_release", claim))

    _successful_payload(b("cobrowser_click", {"selector": "#tab-select", "agent_id": other}))
    assert browser_session.driver.find_element(By.ID, "tab-status").text == "Record selected"
    _successful_payload(b("cobrowser_read", {"selector": "#tab-heading"}))

    created = _successful_payload(a("cobrowser_tab_new", {"url": browser_session.tab_b_url, "agent_id": owner}))
    new_id = created["tab_id"]
    try:
        assert isinstance(new_id, int) and new_id != tab_id
        new_tabs = _successful_payload(a("cobrowser_tab_list", {}))["tabs"]
        assert next(item for item in new_tabs if item["tab_id"] == new_id)["claimed_by"] == owner
        _assert_refused(b("cobrowser_read", {
            "selector": "#tab-heading", "tab_id": new_id, "agent_id": other,
        }), owner)
    finally:
        _successful_payload(a("cobrowser_tab_close", {"tab_id": new_id, "agent_id": owner}))


def _successful_payload(reply: types.CallToolResult) -> JsonObject:
    text = text_content(reply)
    assert not reply.isError, text
    payload = json.loads(text)
    assert payload["success"] is True, payload
    return payload


def test_tab_new_returns_claim_and_navigation_state(
    browser_session: BrowserSession, call_tool: CallTool,
) -> None:
    owner = "tab-new-agent"
    redirect = urljoin(browser_session.tab_b_url, "/tab-redirect")
    slow = urljoin(browser_session.loading_url, "/loading-response")
    browser_session.loading_request_entered.clear()

    for url, agent, expected in (
        (redirect, owner, {"url": browser_session.tab_b_url, "title": "Fixture Tab Bravo", "status": "complete"}),
        (slow, owner, {"status": "loading"}),
        (None, None, {"status": "complete"}),
    ):
        arguments = {key: value for key, value in {"url": url, "agent_id": agent}.items() if value is not None}
        reply = call_tool("cobrowser_tab_new", arguments)
        text = text_content(reply)
        assert not reply.isError, text
        created = json.loads(text.split("\n\nResult: ", 1)[-1])
        new_id = created["tab_id"]
        try:
            assert isinstance(new_id, int)
            assert created["claimed_by"] == agent
            assert {key: created[key] for key in expected} == expected
            if url == slow:
                assert browser_session.loading_request_entered.wait(2)
        finally:
            close = call_tool("cobrowser_tab_close", {"tab_id": new_id, **({"agent_id": agent} if agent else {})})
            assert not close.isError, text_content(close)


def test_required_element_targets_are_discoverable_and_checked(browser_session: BrowserSession) -> None:
    client = HttpTools(browser_session.web)
    browser_session.open_page(browser_session.tab_a_url)
    cases = [
        ("read", {}, "selector or xpath"),
        ("read", {"selector": "", "xpath": None}, "selector or xpath"),
        ("query_all", {}, "selector or xpath"),
        ("type", {"text": "unused"}, "selector or xpath"),
        ("page_section", {}, "selector or xpath"),
        ("page_html", {}, "selector"),
        ("click", {"x": 0}, "x and y"),
        ("doubleclick", {}, "x and y"),
        ("rightclick", {"y": 0}, "x and y"),
        ("drag", {"selector": "#tab-select", "targetX": 0}, "targetSelector"),
        ("drag", {"targetX": 0, "targetY": 0}, "selector"),
        ("native_click", {}, "selector or xpath"),
        ("native_move", {}, "selector or xpath"),
    ]
    for tool, arguments, required in cases:
        reply = client(f"cobrowser_{tool}", arguments)
        assert reply.isError, tool
        payload = json.loads(text_content(reply))
        assert payload["success"] is False and required in payload["error"], (tool, payload)
        assert "result" not in payload, (tool, payload)
        if any(value is None for value in arguments.values()):
            continue  # The SDK separately enforces the advertised string types.
        request = types.CallToolRequest(params=types.CallToolRequestParams(
            name=f"cobrowser_{tool}", arguments=arguments,
        ))
        handler = cobrowser_mcp_server.server.request_handlers[types.CallToolRequest]
        stdio_reply = asyncio.run(handler(request)).root
        assert isinstance(stdio_reply, types.CallToolResult) and stdio_reply.isError
        assert required in text_content(stdio_reply), tool

    response = client.web.post("/mcp", headers=client.headers, json={
        "jsonrpc": "2.0", "id": next(client.ids), "method": "tools/list",
    })
    schemas = {
        tool["name"]: tool["inputSchema"]
        for tool in _rpc_result(response)["tools"]
    }
    stdio_schemas = {tool.name: tool.inputSchema for tool in asyncio.run(cobrowser_mcp_server.list_tools())}
    assert stdio_schemas == schemas
    descriptions = {tool["name"]: tool["description"] for tool in _rpc_result(response)["tools"]}
    assert "selector or XPath" in descriptions["cobrowser_read"]
    assert "both x and y" in descriptions["cobrowser_click"]
    assert "targetSelector or both targetX and targetY" in descriptions["cobrowser_drag"]
    assert schemas["cobrowser_drag"]["required"] == ["selector"]
    assert schemas["cobrowser_page_html"]["required"] == ["selector"]
    assert schemas["cobrowser_type"]["required"] == ["text"]
    assert all("anyOf" not in schema for schema in schemas.values())

    assert "Fixture Tab Alpha" in _successful_payload(
        client("cobrowser_read", {"selector": "#tab-heading", "xpath": "//no-such-element"})
    )["result"]["value"]
    assert "Fixture Tab Alpha" in _successful_payload(
        client("cobrowser_read", {"xpath": "//h1"})
    )["result"]["value"]
    assert browser_session.driver.find_element(By.ID, "tab-status").text == "No record selected"
    point = browser_session.driver.execute_script("""
        const box = document.querySelector('#tab-select').getBoundingClientRect();
        return {x: box.x + box.width / 2, y: box.y + box.height / 2};
    """)
    _successful_payload(client("cobrowser_click", point))
    assert browser_session.driver.find_element(By.ID, "tab-status").text == "Record selected"


def _assert_refused(reply: types.CallToolResult, owner: str) -> None:
    text = text_content(reply)
    assert reply.isError, text
    assert f"claimed by agent {owner}" in text and "cobrowser_tab_list" in text, text
