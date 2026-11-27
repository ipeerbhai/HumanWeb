"""Build the screenshot tool result shared by the two MCP transports."""

import json
from typing import Literal, NotRequired, TypedDict


class Viewport(TypedDict):
    width: int
    height: int


class ScreenshotMetadata(TypedDict):
    scale: float
    viewport: Viewport
    over_base64_limit: NotRequired[bool]


class ScreenshotPayload(ScreenshotMetadata):
    data: str


class TextItem(TypedDict):
    type: Literal["text"]
    text: str


class ImageItem(TypedDict):
    type: Literal["image"]
    mimeType: Literal["image/jpeg"]
    data: str


class ScreenshotResult(TypedDict):
    content: list[ImageItem | TextItem]
    isError: bool


def screenshot_result(payload: ScreenshotPayload) -> ScreenshotResult:
    """Keep image bytes and CSS coordinate metadata in separate MCP items."""
    if not payload.get("data") or not payload.get("scale") or not payload.get("viewport"):
        return {
            "content": [{"type": "text", "text": "Error: Screenshot image or CSS viewport metadata is missing"}],
            "isError": True,
        }

    metadata: ScreenshotMetadata = {"scale": payload["scale"], "viewport": payload["viewport"]}
    if payload.get("over_base64_limit"):
        metadata["over_base64_limit"] = True
    return {
        "content": [
            {"type": "image", "mimeType": "image/jpeg", "data": payload["data"]},
            {"type": "text", "text": json.dumps(metadata)},
        ],
        "isError": False,
    }
