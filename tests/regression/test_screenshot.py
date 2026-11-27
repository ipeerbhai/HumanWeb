"""R2: the client sees a bounded image and can map it back to CSS coordinates."""
import base64
import json
from io import BytesIO

from conftest import BrowserSession, CallTool, JsonObject
from mcp import types
from PIL import Image
from selenium.webdriver.common.by import By


def screenshot_metadata(reply: types.CallToolResult) -> JsonObject:
    if reply.structuredContent is not None:
        return reply.structuredContent
    for item in reply.content:
        if isinstance(item, types.TextContent):
            try:
                metadata = json.loads(item.text)
            except json.JSONDecodeError:
                continue
            if isinstance(metadata, dict) and "scale" in metadata:
                return metadata
    raise AssertionError("Screenshot response is missing scale and CSS viewport metadata")


def image_target(image: Image.Image) -> tuple[float, float]:
    # The fixture target is the only large magenta block. Find it from the
    # returned image, independently of the DOM's CSS geometry and reported scale.
    pixels = image.convert("RGB")
    matches = [
        divmod(index, pixels.width)
        for index, (red, green, blue) in enumerate(pixels.getdata())
        if red >= 180 and green <= 85 and blue >= 130
    ]
    assert matches, "The screenshot did not show the fixture target"
    ys, xs = zip(*matches)
    return (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2


def test_screenshot_can_drive_a_css_click(call_tool: CallTool, browser_session: BrowserSession) -> None:
    browser_session.open_page(browser_session.plain_url)
    width, height = browser_session.driver.execute_script("return [innerWidth, innerHeight]")
    assert width >= 3333 and height >= 1323, f"Fixture viewport is only {width} x {height}"

    reply = call_tool("cobrowser_screenshot", {})
    images = [item for item in reply.content if isinstance(item, types.ImageContent)]
    assert images, "Screenshot is missing an MCP image content item"
    assert not reply.isError
    assert all("data:image/" not in item.text for item in reply.content if isinstance(item, types.TextContent)), (
        "The screenshot still includes an image data URL in text content"
    )
    image_item = images[0]
    assert image_item.mimeType.startswith("image/")
    assert len(image_item.data) <= 350_000, "Screenshot base64 exceeds 350,000 characters"
    with Image.open(BytesIO(base64.b64decode(image_item.data, validate=True))) as image:
        assert max(image.size) <= 1568, "Screenshot's longer side exceeds 1568 pixels"
        image_x, image_y = image_target(image)
        metadata = screenshot_metadata(reply)
        scale = metadata["scale"]
        viewport = metadata["viewport"]
        assert isinstance(scale, (int, float)) and 0 < scale <= 1
        assert (viewport["width"], viewport["height"]) == (width, height)
        assert abs(image.width - width * scale) <= 1
        assert abs(image.height - height * scale) <= 1

    clicked = call_tool("cobrowser_click", {"x": round(image_x / scale), "y": round(image_y / scale)})
    assert not clicked.isError
    assert browser_session.driver.find_element(By.ID, "selection-status").text == "Fixture target"
