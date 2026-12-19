"""Runs JDownloader 2 as a child process of the backend.

Nothing is installed in the image except a JRE. On first start the official
JDownloader.jar is downloaded into JD2_HOME; JD2 then updates itself in place,
so JD2_HOME must be a persistent volume.

JD2 is driven through its local HTTP API (the "deprecated API" in its settings),
which has no authentication and is therefore pinned to loopback. Setting
MYJD_EMAIL and MYJD_PASSWORD additionally signs this JD2 in to MyJDownloader so
it can be watched from there; this app never depends on that connection.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import signal
import time
import zipfile
from pathlib import Path
from urllib.parse import quote

import httpx

JAR_URL = "https://installer.jdownloader.org/JDownloader.jar"
API_PORT = 3128
_MYJD_SETTINGS = "org.jdownloader.api.myjdownloader.MyJDownloaderSettings"

# JD2 prints its whole environment into its logs, so it must never inherit ours:
# that holds the database URI and every site password.
_CHILD_ENV = ("PATH", "JAVA_HOME", "HOME", "LANG", "LC_ALL", "TZ")

# JD2 exits cleanly after applying an update and expects to be started again.
_RESTART_DELAY = 3.0
_MAX_BACKOFF = 300.0
# A run this long counts as healthy, so an old crash does not inflate backoff.
_HEALTHY_AFTER = 180.0
# How long after launch to wait for the saved queue to load. Past this it really
# is empty, and links added later are left as the user put them.
_RESUME_WINDOW = 120.0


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
        self.myjd_email = os.environ.get("MYJD_EMAIL", "").strip()
        self.myjd_state = "signing in"
        self._rules_restart_done = False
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
        # Logs from earlier runs may hold secrets (see _CHILD_ENV); none are needed.
        # The self-updater keeps its own copies under tmp.
        for logs in (self.home / "logs", *self.home.glob("tmp/update/self/*/logs")):
            shutil.rmtree(logs, ignore_errors=True)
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
                cwd=self.home, env={key: os.environ[key] for key in _CHILD_ENV if key in os.environ},
                stdin=asyncio.subprocess.DEVNULL, stdout=log, stderr=log,
            )
            watcher = asyncio.create_task(self._watch_ready())
            try:
                return await self._proc.wait()
            finally:
                watcher.cancel()
        finally:
            log.close()

    async def _watch_ready(self) -> None:
        # One resume per launch, so a queue the user stops later stays stopped.
        resumed = not _flag("JD2_AUTO_START", True)
        ready_at: float | None = None
        while True:
            try:
                self.version = int(await self.call("/jd/version", timeout=5))
                if self.state != "running":
                    print(f"[jd2] ready, core revision {self.version}")
                self.state, self.detail = "running", ""
                await self._check_myjd()
                if self._package_folder_rule_differs() and not self._rules_restart_done:
                    # JD2 only writes its rule file while running for the first
                    # time, and loads it at startup, so bounce it once.
                    self._rules_restart_done = True
                    self.state, self.detail = "restarting", "applying folder settings"
                    await self.restart()
                elif not resumed:
                    ready_at = ready_at or time.monotonic()
                    resumed = await self._resume_downloads() or time.monotonic() - ready_at > _RESUME_WINDOW
            except (Jd2Error, OSError, TypeError, ValueError):
                if self.state == "running":
                    self.state, self.detail = "unresponsive", "the local API stopped answering"
            await asyncio.sleep(5 if self.state != "running" or not resumed else 30)

    async def _resume_downloads(self) -> bool:
        """Start the saved queue after a restart. True once it is running.

        JD2 comes back idle: its own autostart setting has no effect headless,
        even set to ALWAYS. Its API also answers before the saved list is
        loaded, so an empty queue means "ask again", not "nothing to do".
        """
        if await self.call("/downloadcontroller/getCurrentState", timeout=5) == "RUNNING":
            return True
        links = await self.call("/downloadsV2/queryLinks", {"enabled": True, "finished": True}, timeout=10)
        if any(link.get("enabled") and not link.get("finished") for link in links or []):
            await self.call("/downloadcontroller/start", timeout=10)
            print("[jd2] resuming the saved downloads")
        return False

    async def _check_myjd(self) -> None:
        """Work out the sign-in result, which JD2 never reports directly.

        It only writes a sign-in log when an attempt fails. On success the
        server assigns this JD2 a device ID, which then stays in its settings.
        """
        if not self.myjd_email:
            return
        failure = self._myjd_failure()
        if failure:
            self.myjd_state = f"failed: {failure}"
        elif await self.call("/config/get", _MYJD_SETTINGS, None, "UniqueDeviceIDV2", timeout=5):
            self.myjd_state = "connected"
        else:
            self.myjd_state = "signing in"

    def _myjd_failure(self) -> str | None:
        logs = sorted(
            (self.home / "logs").rglob("*MyJDownloaderController.log.0"),
            key=lambda path: path.stat().st_mtime,
        )
        if not logs:
            return None
        with logs[-1].open("rb") as log:
            log.seek(max(0, log.seek(0, os.SEEK_END) - 200_000))
            failures = re.findall(r"client\.exceptions\.(\w+)Exception", log.read().decode("utf-8", "ignore"))
        if not failures:
            return None
        # JD2 gives up on a rejected login but keeps retrying anything else, so
        # an old entry of another kind means a later attempt got through.
        rejected = re.search(r"Email|Auth|Login|Password", failures[-1])
        recent = time.time() - logs[-1].stat().st_mtime < 600
        return failures[-1] if rejected or recent else None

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
        # Otherwise small packages are lumped together as "Various Files", and
        # downloads are matched back to their game by package name.
        self._merge("org.jdownloader.gui.views.linkgrabber.addlinksdialog.LinkgrabberSettings.json", {
            "variouspackageenabled": False,
        })
        if self.download_root:
            self._merge("org.jdownloader.settings.GeneralSettings.json", {
                "defaultdownloadfolder": self.download_root,
            })

        password = os.environ.get("MYJD_PASSWORD", "")
        if self.myjd_email and password:
            self._merge(f"{_MYJD_SETTINGS}.json", {
                "email": self.myjd_email,
                "password": password,
                "autoconnectenabledv2": True,
                # Distinct from a separate JDownloader on the same account.
                "devicename": os.environ.get("MYJD_DEVICE_NAME", "").strip() or "AIOgames",
            })
        self._set_package_folders(_flag("JD2_PACKAGE_FOLDERS"))

    @property
    def _rules_path(self) -> Path:
        return self.home / "cfg" / "org.jdownloader.controlling.packagizer.PackagizerSettings.rulelist.json"

    def _load_rules(self) -> tuple[list, list]:
        """All packagizer rules, and those that make a folder per package."""
        try:
            rules = json.loads(self._rules_path.read_text("utf-8"))
        except (OSError, ValueError):
            return [], []
        return rules, [
            rule for rule in rules
            if rule.get("staticRule") and rule.get("downloadDestination") == "<jd:packagename>"
        ]

    def _package_folder_rule_differs(self) -> bool:
        wanted = _flag("JD2_PACKAGE_FOLDERS")
        return any(rule.get("enabled") != wanted for rule in self._load_rules()[1])

    def _set_package_folders(self, enabled: bool) -> None:
        """Toggle JD2's stock "subfolder per package" rule. Call while JD2 is stopped.

        Off by default: the library reads titles and versions from archive names,
        and a folder around each one gets mixed into the title.
        """
        rules, folder_rules = self._load_rules()
        if not self._package_folder_rule_differs():
            return
        for rule in folder_rules:
            rule["enabled"] = enabled
        self._rules_path.write_text(json.dumps(rules), "utf-8")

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
            "myjd": self.myjd_state if self.myjd_email else None,
        }


manager = Jd2Manager()
