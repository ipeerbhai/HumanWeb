"""R3: native input reports a refusal if no Firefox target can be confirmed."""
import sys
from time import monotonic

import pytest
from conftest import BrowserSession, CallTool, JsonObject, text_content

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="Native target refusal is a Linux contract")


@pytest.fixture(scope="module")
def native_session(browser_session: BrowserSession) -> BrowserSession:
    browser_session.enable_native_control()
    return browser_session


@pytest.mark.parametrize(
    ("command", "arguments", "check_pointer"),
    [
        pytest.param("move", {"selector": "#target"}, True, id="move"),
        pytest.param("click", {"selector": "#other-target"}, True, id="click"),
        pytest.param("scroll", {"clicks": -3}, False, id="scroll"),
        pytest.param("type", {"text": "synthetic fixture input"}, False, id="type"),
        pytest.param("hotkey", {"keys": ["shift", "f10"]}, False, id="hotkey"),
    ],
)
def test_native_input_requires_confirmed_firefox(
    call_tool: CallTool, native_session: BrowserSession,
    command: str, arguments: JsonObject, check_pointer: bool,
) -> None:
    before = native_session.pointer_position() if check_pointer else None
    started = monotonic()
    reply = call_tool(f"cobrowser_native_{command}", arguments)
    elapsed = monotonic() - started
    after = native_session.pointer_position() if check_pointer else None
    text = text_content(reply)
    detail = text.casefold()
    confirmed_refusal = (
        reply.isError and all(word in detail for word in ("firefox", "window", "confirm", "target"))
        and any(phrase in detail for phrase in ("could not", "cannot", "not confirmed", "unconfirmed"))
    )
    assert confirmed_refusal and before == after and elapsed < 5, (
        f"Expected prompt refusal before native {command}; isError={reply.isError}, "
        f"pointer={before}->{after}, elapsed={elapsed:.2f}s, reply={text[:600]!r}"
    )
