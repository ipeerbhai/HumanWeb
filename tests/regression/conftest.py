"""Run the CoBrowser tool routes against an isolated Firefox and service."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
from pathlib import Path
from select import select
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import monotonic, sleep
from types import FrameType
from typing import Any

import httpx
import pytest
from mcp import types
from selenium.webdriver import Firefox, FirefoxOptions
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.service import Service
from selenium.webdriver.support.ui import WebDriverWait

REPO = Path(__file__).resolve().parents[2]
PAGES = Path(__file__).with_name("pages")
LIVE_PORT = 8677
TOOL_TIMEOUT = 6.0

# Arguments and JSON-RPC envelopes vary by tool and negotiated route.
JsonObject = dict[str, Any]
CallTool = Callable[[str, JsonObject], types.CallToolResult]


@dataclass
class BrowserSession:
    driver: Firefox
    popup_url: str
    web: httpx.Client
    display_env: dict[str, str]
    outer_url: str
    inner_url: str
    plain_url: str
    records_url: str
    tab_a_url: str
    tab_b_url: str
    framed_records_url: str
    loading_url: str
    loading_request_entered: Event

    def open_page(self, url: str) -> None:
        self.driver.get(url)
        WebDriverWait(self.driver, 10).until(
            lambda driver: driver.find_elements(By.ID, "cobrowser-overlay"),
            "The top-level CoBrowser content script did not load",
        )

    def enable_native_control(self) -> None:
        _open_popup(self.driver, self.popup_url)
        checkbox = self.driver.find_element(By.ID, "allow-native-control")
        if not checkbox.is_selected():
            checkbox.click()
        stored = self.driver.execute_async_script(
            """
            const done = arguments[0];
            browser.storage.local.get('allowNativeControl').then(
                ({allowNativeControl}) => done(allowNativeControl === true));
            """
        )
        assert stored is True, "The popup did not save native-control permission"
        self.open_page(self.plain_url)
        # A tab-list round trip uses the same extension socket as permission sync.
        reply = HttpTools(self.web)("cobrowser_tab_list", {})
        assert not reply.isError, text_content(reply)

    def pointer_position(self) -> tuple[int, int]:
        output = subprocess.run(
            ["xdotool", "getmouselocation", "--shell"],
            env=self.display_env,
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        ).stdout
        values = dict(line.split("=", 1) for line in output.splitlines())
        return int(values["X"]), int(values["Y"])


class HttpTools:
    def __init__(self, web: httpx.Client) -> None:
        self.web = web
        self.ids = count(1)
        response = web.post("/mcp", json={
            "jsonrpc": "2.0",
            "id": next(self.ids),
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "cobrowser-regression", "version": "1"},
            },
        })
        initialized = _rpc_result(response)
        self.headers = {
            "Mcp-Session-Id": response.headers["Mcp-Session-Id"],
            "MCP-Protocol-Version": initialized["protocolVersion"],
        }
        web.post("/mcp", headers=self.headers, json={
            "jsonrpc": "2.0", "method": "notifications/initialized",
        }).raise_for_status()

    def __call__(self, name: str, arguments: JsonObject) -> types.CallToolResult:
        result = _rpc_result(self.web.post("/mcp", headers=self.headers, json={
            "jsonrpc": "2.0",
            "id": next(self.ids),
            "method": "tools/call",
            "params": {"name": name, "arguments": {"timeout": 4, **arguments}},
        }))
        return types.CallToolResult.model_validate(result)


def _rpc_result(response: httpx.Response) -> JsonObject:
    response.raise_for_status()
    envelope = response.json()
    assert "result" in envelope, f"Expected an MCP tool result, received {envelope.get('error')!r}"
    return envelope["result"]


def text_content(reply: types.CallToolResult) -> str:
    return "\n".join(block.text for block in reply.content if isinstance(block, types.TextContent))


@contextmanager
def _defer_ctrl_c() -> Iterator[None]:
    interrupted = False

    def defer(_signal: int, _frame: FrameType | None) -> None:
        nonlocal interrupted
        interrupted = True

    previous = signal.signal(signal.SIGINT, defer)
    try:
        yield
    finally:
        signal.signal(signal.SIGINT, previous)
        if interrupted:
            signal.raise_signal(signal.SIGINT)


def _stop_process_group(process: subprocess.Popen[bytes]) -> None:
    with _defer_ctrl_c():
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            # Escalate for the whole group below, including any surviving grandchildren.
            pass
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=5)


@contextmanager
def _process(
    command: list[str],
    log: Path,
    *,
    env: dict[str, str],
    pass_fds: tuple[int, ...] = (),
) -> Iterator[subprocess.Popen[bytes]]:
    with log.open("wb") as output:
        process = None
        try:
            with _defer_ctrl_c():
                process = subprocess.Popen(
                    command, cwd=REPO, env=env, stdin=subprocess.DEVNULL,
                    stdout=output, stderr=subprocess.STDOUT, pass_fds=pass_fds,
                    start_new_session=True,
                )
            yield process
        finally:
            if process is not None:
                _stop_process_group(process)


@contextmanager
def _display(root: Path) -> Iterator[dict[str, str]]:
    env = os.environ.copy()
    for name in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"):
        env.pop(name, None)
    env.update(MOZ_HEADLESS="1", NO_PROXY="127.0.0.1,localhost")
    read_fd, write_fd = os.pipe()
    try:
        log = root / "xvfb.log"
        with _process(
            ["Xvfb", "-displayfd", str(write_fd), "-screen", "0", "4096x2160x24", "-nolisten", "tcp"],
            log, env=env, pass_fds=(write_fd,),
        ) as xvfb:
            os.close(write_fd)
            write_fd = -1
            if not select([read_fd], [], [], 10)[0]:
                raise RuntimeError("Xvfb did not allocate a display; service was not started")
            display_number = os.read(read_fd, 64).strip()
            if not display_number.isdigit() or xvfb.poll() is not None:
                raise RuntimeError(f"Xvfb failed; service was not started: {log.read_text()[-2000:]}")
            env["DISPLAY"] = f":{display_number.decode('ascii')}"
            yield env
    finally:
        os.close(read_fd)
        if write_fd >= 0:
            os.close(write_fd)


@contextmanager
def _service(root: Path, display_env: dict[str, str]) -> Iterator[tuple[int, httpx.Client]]:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        assert port != LIVE_PORT
        listener.listen()
        log = root / "service.log"
        env = {**display_env, "PYTHONUNBUFFERED": "1"}
        with _process(
            [sys.executable, "-m", "uvicorn", "src.Library.cobrowser_service:app",
             "--fd", str(listener.fileno())],
            log, env=env, pass_fds=(listener.fileno(),),
        ) as service, httpx.Client(
            base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=TOOL_TIMEOUT,
        ) as web:
            listener.close()
            deadline = monotonic() + 15
            while service.poll() is None and monotonic() < deadline:
                try:
                    if web.get("/", timeout=0.5).json() == {"status": "ok", "service": "cobrowser"}:
                        break
                except (httpx.ConnectError, httpx.TimeoutException):
                    sleep(0.1)
            else:
                raise RuntimeError(f"Test CoBrowser service did not start: {log.read_text()[-3500:]}")
            yield port, web


@contextmanager
def _site(pages: dict[str, str], *, loading_request_entered: Event | None = None) -> Iterator[str]:
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/tab-redirect" and "/tabB.html" in pages:
                self.send_response(302)
                self.send_header("Location", "/tabB.html")
                self.end_headers()
                return
            if self.path == "/loading-response" and loading_request_entered is not None:
                loading_request_entered.set()
                sleep(6)
                # The browser leaves the page before this response finishes.
                with suppress(BrokenPipeError, ConnectionResetError):
                    self._send_page("")
                return
            page = pages.get(self.path)
            if page is None:
                self.send_error(404)
                return
            self._send_page(page)

        def _send_page(self, page: str) -> None:
            content = page.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def _copy_extension(root: Path, port: int) -> Path:
    target = root / "extension"
    shutil.copytree(REPO / "src/extension-cobrowser", target, ignore=shutil.ignore_patterns("node_modules"))
    background = target / "background/background.js"
    source = background.read_bytes()
    address = b"  serviceUrl: 'ws://localhost:8677',"
    assert source.splitlines().count(address) == 1, "The extension service address changed"
    background.write_bytes(source.replace(address, f"  serviceUrl: 'ws://127.0.0.1:{port}',".encode(), 1))
    return target


def _extension_uuid(profile: Path, addon_id: str) -> str | None:
    preferences = (profile / "prefs.js").read_text()
    found = re.search(r'^user_pref\("extensions\.webextensions\.uuids", (.+)\);$', preferences, re.MULTILINE)
    if found:
        return json.loads(json.loads(found[1])).get(addon_id)
    return None


class FirefoxProcessGroup(Service):
    def _start_process(self, path: str) -> None:
        with _defer_ctrl_c():
            super()._start_process(path)

    def _terminate_process(self) -> None:
        process = self.process
        if process is not None:
            try:
                _stop_process_group(process)
            finally:
                if process.stdin is not None:
                    process.stdin.close()
                self.process = None


@contextmanager
def _firefox(
    root: Path, extension: Path, env: dict[str, str],
) -> Iterator[tuple[Firefox, str]]:
    profile = root / "profile"
    profile.mkdir()
    options = FirefoxOptions()
    for argument in ("-headless", "-profile", str(profile)):
        options.add_argument(argument)
    options.set_preference("layout.css.devPixelsPerPx", "1.0")
    options.set_preference("dom.disable_open_during_load", True)
    with (root / "geckodriver.log").open("wb") as output:
        service = FirefoxProcessGroup(
            "/snap/bin/geckodriver",
            service_args=["--profile-root", str(root), "--allow-system-access"],
            env=env, log_output=output, popen_kw={"start_new_session": True},
        )
        try:
            with Firefox(options=options, service=service) as driver:
                assert driver.capabilities["moz:headless"] is True
                assert Path(driver.capabilities["moz:profile"]).resolve() == profile.resolve()
                driver.set_page_load_timeout(15)
                driver.set_script_timeout(6)
                addon = driver.install_web_extension(str(extension), permanent=False)
                uuid = WebDriverWait(driver, 10).until(
                    lambda _: _extension_uuid(profile, addon.id),
                    "Firefox did not write the temporary extension's internal UUID",
                )
                driver.set_window_rect(width=3500, height=1500)
                yield driver, f"moz-extension://{uuid}/popup/popup.html"
        finally:
            service._terminate_process()


def _open_popup(driver: Firefox, url: str) -> None:
    # WebDriver's content navigation rejects moz-extension URLs. Open the
    # actual popup using the UI of this disposable Firefox, then leave it
    # to the ordinary content context to operate the popup controls.
    with driver.context("chrome"):
        driver.execute_script(
            """
            gBrowser.selectedBrowser.loadURI(Services.io.newURI(arguments[0]), {
                triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
            });
            """,
            url,
        )
    WebDriverWait(driver, 10).until(lambda session: session.find_elements(By.ID, "connect-btn"))


@pytest.fixture(scope="module")
def browser_session() -> Iterator[BrowserSession]:
    # The snap needs both the temporary profile and the extension under visible home paths.
    with TemporaryDirectory(prefix="humanweb-regression-", dir=Path.home()) as directory:
        root = Path(directory)
        with _display(root) as env, _service(root, env) as (port, web):
            extension = _copy_extension(root, port)
            with _firefox(root, extension, env) as (driver, popup):
                _open_popup(driver, popup)
                driver.find_element(By.ID, "connect-btn").click()
                WebDriverWait(driver, 10).until(
                    lambda session: session.find_element(By.ID, "connection-status").text == "Connected"
                )
                session_id = driver.find_element(By.ID, "session-id").get_attribute("title")
                active = web.get("/v1/cobrowser/sessions/active")
                active.raise_for_status()
                assert active.json()["sessions"] == [session_id], "The popup did not connect the test service"
                inner = (PAGES / "inner.html").read_text()
                plain = (PAGES / "plain.html").read_text()
                pages = {
                    "/inner": inner,
                    "/plain": plain,
                    "/records.html": (PAGES / "records.html").read_text(),
                    "/tabA.html": (PAGES / "tabA.html").read_text(),
                    "/tabB.html": (PAGES / "tabB.html").read_text(),
                    "/loading.html": (PAGES / "loading.html").read_text(),
                }
                loading_request_entered = Event()
                with _site(pages, loading_request_entered=loading_request_entered) as content:
                    shell_page = (PAGES / "outer.html").read_text()
                    outer = shell_page.replace("{{INNER_URL}}", f"{content}/inner")
                    framed_records = shell_page.replace("{{INNER_URL}}", f"{content}/records.html")
                    with _site({"/outer": outer, "/framed-records": framed_records}) as shell:
                        yield BrowserSession(driver, popup, web, env,
                                             f"{shell}/outer", f"{content}/inner", f"{content}/plain",
                                             f"{content}/records.html", f"{content}/tabA.html",
                                             f"{content}/tabB.html", f"{shell}/framed-records",
                                             f"{content}/loading.html", loading_request_entered)


@pytest.fixture(params=["http", "wrapper"])
def call_tool(
    request: pytest.FixtureRequest, browser_session: BrowserSession, monkeypatch: pytest.MonkeyPatch,
) -> CallTool:
    if request.param == "http":
        return HttpTools(browser_session.web)

    from src.Library import cobrowser_mcp_server as wrapper

    monkeypatch.setattr(wrapper, "COBROWSER_SERVICE_URL", str(browser_session.web.base_url).rstrip("/"))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")

    def call(name: str, arguments: JsonObject) -> types.CallToolResult:
        request = types.CallToolRequest(params=types.CallToolRequestParams(name=name, arguments=arguments))

        async def invoke() -> types.CallToolResult:
            result = await wrapper.server.request_handlers[types.CallToolRequest](request)
            assert isinstance(result.root, types.CallToolResult)
            return result.root

        return asyncio.run(asyncio.wait_for(invoke(), timeout=TOOL_TIMEOUT))

    return call
