"""Runs JDownloader 2 as a child process of the backend.

Nothing is installed in the image except a JRE. On first start the official
JDownloader.jar is downloaded into JD2_HOME; JD2 then updates itself in place,
so JD2_HOME must be a persistent volume.

JD2 runs headless with no MyJDownloader account. It is driven through its local
HTTP API (the "deprecated API" in its settings), which has no authentication
and is therefore pinned to loopback.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import signal
import time
import zipfile
from pathlib import Path
from urllib.parse import quote

import httpx

JAR_URL = "https://installer.jdownloader.org/JDownloader.jar"
API_PORT = 3128

# JD2 exits cleanly after applying an update and expects to be started again.
_RESTART_DELAY = 3.0
_MAX_BACKOFF = 300.0
# A run this long counts as healthy, so an old crash does not inflate backoff.
_HEALTHY_AFTER = 180.0


def _flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    return default if raw is None else raw.strip().lower() in {"1", "true", "yes", "on"}


class Jd2Error(RuntimeError):
    """JD2 is unreachable, or rejected a call."""


class Jd2Manager:
    def __init__(self) -> None:
        self.enabled = _flag("JD2_LOCAL_ENABLED")
        self.home = Path(os.environ.get("JD2_HOME", "/data/jd2"))
        self.download_root = (
            os.environ.get("JD2_DOWNLOAD_ROOT") or os.environ.get("LIBRARY_DOWNLOAD_ROOT") or ""
        ).strip()
        self.state = "disabled" if not self.enabled else "stopped"
        self.detail = ""
        self.version: int | None = None
        self.launches = 0
        self._proc: asyncio.subprocess.Process | None = None
        self._task: asyncio.Task | None = None
        self._stopping = False

    # ── lifecycle ──────────────────────────────────────────────────────────
    def start(self) -> None:
        if self.enabled and self._task is None:
            self._task = asyncio.create_task(self._supervise())

    async def stop(self) -> None:
        self._stopping = True
        await self._terminate()
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None

    async def restart(self) -> None:
        """Stop the current process; the supervisor brings up a new one."""
        await self._terminate()

    async def _terminate(self) -> None:
        proc = self._proc
        if proc is None or proc.returncode is not None:
            return
        # SIGTERM triggers JD2's shutdown hook, which saves the download list.
        proc.send_signal(signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=20)
        except asyncio.TimeoutError:
            proc.kill()

    async def _supervise(self) -> None:
        delay = _RESTART_DELAY
        while not self._stopping:
            started = time.monotonic()
            try:
                await self._ensure_jar()
                self._write_config()
                code = await self._run_once()
                self.detail = f"exited with code {code}"
                print(f"[jd2] {self.detail}; restarting")
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 - keep supervising
                code = -1
                self.state, self.detail = "error", str(error) or type(error).__name__
                print(f"[jd2] {self.detail}")

            clean = code == 0 or time.monotonic() - started > _HEALTHY_AFTER
            delay = _RESTART_DELAY if clean else min(delay * 2, _MAX_BACKOFF)
            self.version = None
            if code != -1:
                self.state = "restarting"
            await asyncio.sleep(delay)

    async def _run_once(self) -> int:
        self.launches += 1
        self.state, self.detail = "starting", "first start downloads updates and can take a few minutes"
        opts = os.environ.get("JD2_JAVA_OPTS", "-Xmx512m").split()
        log = (self.home / "aio-console.log").open("wb")
        try:
            self._proc = await asyncio.create_subprocess_exec(
                "java", *opts, "-Djava.awt.headless=true", "-jar", "JDownloader.jar", "-norestart",
                cwd=self.home, stdin=asyncio.subprocess.DEVNULL, stdout=log, stderr=log,
            )
            watcher = asyncio.create_task(self._watch_ready())
            try:
                return await self._proc.wait()
            finally:
                watcher.cancel()
        finally:
            log.close()

    async def _watch_ready(self) -> None:
        while True:
            try:
                self.version = int(await self.call("/jd/version", timeout=5))
                if self.state != "running":
                    print(f"[jd2] ready, core revision {self.version}")
                self.state, self.detail = "running", ""
            except (Jd2Error, TypeError, ValueError):
                if self.state == "running":
                    self.state, self.detail = "unresponsive", "the local API stopped answering"
            await asyncio.sleep(5 if self.state != "running" else 30)

    # ── installation ───────────────────────────────────────────────────────
    async def _ensure_jar(self) -> None:
        jar = self.home / "JDownloader.jar"
        if jar.exists():
            return
        self.state, self.detail = "installing", "downloading JDownloader.jar"
        self.home.mkdir(parents=True, exist_ok=True)
        tmp = jar.with_suffix(".part")
        digest = hashlib.sha256()
        timeout = httpx.Timeout(60, connect=20)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            async with client.stream("GET", JAR_URL) as response:
                response.raise_for_status()
                with tmp.open("wb") as out:
                    async for chunk in response.aiter_bytes():
                        digest.update(chunk)
                        out.write(chunk)

        # An error page saved as a .jar would otherwise fail on every launch.
        if not zipfile.is_zipfile(tmp):
            tmp.unlink(missing_ok=True)
            raise Jd2Error("the downloaded JDownloader.jar is not a valid archive")
        expected = os.environ.get("JD2_JAR_SHA256", "").strip().lower()
        if expected and digest.hexdigest() != expected:
            tmp.unlink(missing_ok=True)
            raise Jd2Error("JDownloader.jar does not match JD2_JAR_SHA256")
        tmp.replace(jar)
        print(f"[jd2] installed JDownloader.jar sha256={digest.hexdigest()}")

    def _write_config(self) -> None:
        """Enforce the settings this integration relies on, keeping the rest."""
        self._merge("org.jdownloader.api.RemoteAPIConfig.json", {
            "deprecatedapienabled": True,
            "deprecatedapilocalhostonly": True,
            "deprecatedapiport": API_PORT,
        })
        if self.download_root:
            self._merge("org.jdownloader.settings.GeneralSettings.json", {
                "defaultdownloadfolder": self.download_root,
            })

    def _merge(self, name: str, values: dict) -> None:
        path = self.home / "cfg" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            current = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            current = {}
        if any(current.get(key) != value for key, value in values.items()):
            path.write_text(json.dumps({**current, **values}, indent=2), "utf-8")

    # ── API ────────────────────────────────────────────────────────────────
    async def call(self, path: str, *params, timeout: float = 20):
        """Call the local API. Parameters are positional JSON, not key=value."""
        query = "&".join(quote(json.dumps(param), safe="") for param in params)
        url = f"http://127.0.0.1:{API_PORT}{path}" + (f"?{query}" if query else "")
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                response = await client.get(url)
            body = response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise Jd2Error(f"JDownloader is not answering ({type(error).__name__})") from error
        if not response.is_success or not isinstance(body, dict) or "data" not in body:
            kind = body.get("type") if isinstance(body, dict) else None
            raise Jd2Error(f"JDownloader rejected {path}: {kind or response.status_code}")
        return body["data"]

    def status(self) -> dict:
        return {
            "enabled": self.enabled,
            "state": self.state,
            "detail": self.detail,
            "version": self.version,
            "launches": self.launches,
            "downloadRoot": self.download_root,
        }


manager = Jd2Manager()
