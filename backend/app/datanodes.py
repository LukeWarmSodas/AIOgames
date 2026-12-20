"""Turn a DataNodes page link into the direct file link JD2 can download.

DataNodes hides the file behind two pages of buttons: a short countdown and
"Continue", then a Cloudflare Turnstile check, a 5 s wait and "Free download".
A plain HTTP replay of the forms is rejected (the buttons run page scripts), so
this drives a real browser: invisible_playwright, the stealth Firefox Byparr
uses. Like Byparr it never runs scripts in the page (that resets Cloudflare's
check); it only reads the page through locators and clicks with the mouse.

Each link gets a session. It first tries to get through on its own. If the
Cloudflare check doesn't pass, the session stays open as "needs_user": AIOgames
shows the user a live picture of the page and forwards their clicks, so they can
tick the box themselves. Once the check passes the session finishes the clicks
and reports the direct link.

The direct link is tied to this machine's IP and expires, so it is used right
away by JD2, which runs in the same container.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote, unquote

log = logging.getLogger("aiogames.datanodes")

_DATANODES_RE = re.compile(r"^https?://(?:www\.)?datanodes\.to/[a-z0-9]{8,}", re.I)


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


AUTO_SECONDS = _env_int("DATANODES_AUTO_SECONDS", 75)          # own attempt (a clean run takes ~30 s)
MANUAL_SECONDS = _env_int("DATANODES_MANUAL_MINUTES", 15) * 60  # how long a session waits for the user
MAX_WAITING = _env_int("DATANODES_MAX_WAITING", 2)              # browsers kept open for the user
VIEWPORT = {"width": 1280, "height": 900}

# Automatic attempts run one browser at a time; sessions waiting for the user
# hold their own browser outside this lock, capped by MAX_WAITING.
_AUTO_LOCK = asyncio.Lock()


class DatanodesError(RuntimeError):
    pass


def is_datanodes_url(url: str) -> bool:
    return bool(_DATANODES_RE.match((url or "").strip()))


def resolver_enabled() -> bool:
    return (os.environ.get("DATANODES_RESOLVER", "true").strip().lower()) not in ("0", "false", "no", "off")


@dataclass
class Session:
    id: str
    url: str
    title: str = ""
    status: str = "starting"  # starting | auto | needs_user | resolved | failed
    direct_url: str = ""
    error: str = ""
    created_at: float = field(default_factory=time.time)
    needs_user_since: float = 0.0
    auto_only: bool = False  # fail instead of waiting for the user (re-resolving mid-download)
    kind: str = "datanodes"  # or "assist": the user does the clicking (hostassist.py)
    host: str = "DataNodes"
    viewport: dict = field(default_factory=lambda: dict(VIEWPORT))
    file_name: str = ""
    page: object = None
    task: object = None
    launched: bool = False
    launch_retries: int = 0
    changed: asyncio.Event = field(default_factory=asyncio.Event)

    def public(self) -> dict:
        done = {}
        if self.status == "resolved":
            done = {"directUrl": self.direct_url, "fileName": self.file_name}
            if self.kind == "datanodes":
                done["proxyPath"] = proxy_path(self.url)
        return {
            "id": self.id,
            "url": self.url,
            "title": self.title,
            "kind": self.kind,
            "host": self.host,
            "viewport": self.viewport,
            "status": self.status,
            "error": self.error,
            "createdAt": self.created_at,
            "expiresAt": (self.needs_user_since + MANUAL_SECONDS) if self.needs_user_since else None,
            **done,
        }

    def set(self, status: str, **values) -> None:
        self.status = status
        for key, value in values.items():
            setattr(self, key, value)
        self.changed.set()
        self.changed = asyncio.Event()


_SESSIONS: dict[str, Session] = {}
# DataNodes file code -> (page URL, latest direct link). Also kept on disk next
# to JD2's own list, so a download JD2 resumes after a restart still works.
_DIRECT: dict[str, tuple[str, str]] = {}
_STORE = Path(os.environ.get("JD2_HOME", "/data/jd2")) / "aio-datanodes.json"
_STORE_LIMIT = 500
_store_loaded = False


def _load_store() -> None:
    global _store_loaded  # noqa: PLW0603
    if _store_loaded:
        return
    _store_loaded = True
    try:
        saved = json.loads(_STORE.read_text(encoding="utf-8"))
        for code, (page_url, direct) in saved.items():
            _DIRECT.setdefault(str(code), (str(page_url), str(direct)))
    except FileNotFoundError:
        pass
    except Exception as error:  # noqa: BLE001 - a bad file only costs a re-resolve
        log.warning("Could not read %s: %s", _STORE, error)


def _remember(url: str, direct: str) -> None:
    _load_store()
    code = _file_code(url)
    _DIRECT.pop(code, None)  # re-insert last, so the oldest are dropped first
    _DIRECT[code] = (url, direct)
    while len(_DIRECT) > _STORE_LIMIT:
        _DIRECT.pop(next(iter(_DIRECT)))
    try:
        _STORE.parent.mkdir(parents=True, exist_ok=True)
        temp = _STORE.with_suffix(".tmp")
        temp.write_text(json.dumps(_DIRECT), encoding="utf-8")
        temp.replace(_STORE)
    except OSError as error:
        log.warning("Could not save %s: %s", _STORE, error)


_REFRESH_LOCKS: dict[str, asyncio.Lock] = {}


def _file_code(url: str) -> str:
    match = re.match(r"^https?://(?:www\.)?datanodes\.to/([a-z0-9]{8,})(?:/([^?#]*))?", url.strip(), re.I)
    if not match:
        raise DatanodesError("Not a DataNodes file link.")
    return match.group(1).lower()


def _file_name(url: str) -> str:
    match = re.match(r"^https?://(?:www\.)?datanodes\.to/[a-z0-9]{8,}/([^?#/]+)", url.strip(), re.I)
    return match.group(1) if match else "download.bin"


def proxy_path(url: str) -> str:
    """Local path JD2 downloads from (see routers/datanodes.py): the backend
    fetches the file itself because Cloudflare in front of DataNodes' file
    servers blocks JD2's Java connection fingerprint."""
    return f"/api/datanodes/file/{_file_code(url)}/{quote(unquote(_file_name(url)), safe='')}"


def cached_direct(code: str) -> str | None:
    _load_store()
    entry = _DIRECT.get(code.lower())
    return entry[1] if entry else None


async def refresh_direct(code: str, name: str, stale: str | None = None) -> str:
    """Get a fresh direct link for a file (automatic only). Concurrent callers
    share one browser run; a link newer than `stale` is reused. The page URL is
    rebuilt from the relay path when nothing is remembered about the file."""
    _load_store()
    code = code.lower()
    lock = _REFRESH_LOCKS.setdefault(code, asyncio.Lock())
    async with lock:
        page_url, direct = _DIRECT.get(code) or (f"https://datanodes.to/{code}/{quote(name, safe='')}", None)
        if direct and direct != stale:
            return direct
        session = await start_session(page_url, "refresh", auto_only=True)
        await wait_for(session, AUTO_SECONDS + 420)
        if session.status != "resolved":
            raise DatanodesError(session.error or "Could not refresh the DataNodes link.")
        return session.direct_url


def get_session(session_id: str) -> Session | None:
    return _SESSIONS.get(session_id)


def sessions_needing_user() -> list[dict]:
    # An assisted page is listed while its browser starts (up to a minute when
    # cold), so its window opens right away.
    return [
        s.public() for s in _SESSIONS.values()
        if s.status == "needs_user" or (s.kind == "assist" and s.status == "starting")
    ]


def _prune() -> None:
    cutoff = time.time() - 3600
    for key in [k for k, s in _SESSIONS.items() if s.status in ("resolved", "failed") and s.created_at < cutoff]:
        _SESSIONS.pop(key, None)


async def start_session(url: str, title: str = "", auto_only: bool = False) -> Session:
    """Start resolving a link in the background and return its session."""
    from . import hostassist

    host = hostassist.host_for(url)
    if host:
        _prune()
        session = Session(
            id=secrets.token_urlsafe(9), url=url.strip(), title=title[:200],
            kind="assist", host=host, viewport=dict(hostassist.VIEWPORT),
        )
        _SESSIONS[session.id] = session
        session.task = asyncio.create_task(hostassist.run(session))
        return session
    if not is_datanodes_url(url):
        raise DatanodesError("Not a supported file link.")
    _prune()
    session = Session(id=secrets.token_urlsafe(9), url=url, title=title[:200], auto_only=auto_only)
    _SESSIONS[session.id] = session
    asyncio.create_task(_run(session))
    return session


async def wait_for(session: Session, timeout: float) -> Session:
    """Wait until the session is resolved, failed or needs the user (or timeout)."""
    deadline = time.time() + timeout
    while session.status in ("starting", "auto"):
        remaining = deadline - time.time()
        if remaining <= 0:
            break
        event = session.changed
        try:
            await asyncio.wait_for(event.wait(), timeout=remaining)
        except asyncio.TimeoutError:
            break
    return session


async def screenshot(session: Session) -> bytes:
    if session.status != "needs_user" or session.page is None:
        raise DatanodesError("This check is no longer waiting.")
    return await session.page.screenshot(type="jpeg", quality=70)


async def click(session: Session, x: float, y: float) -> None:
    """Forward a click from the user, in page pixels (0..VIEWPORT)."""
    if session.status != "needs_user" or session.page is None:
        raise DatanodesError("This check is no longer waiting.")
    x = max(0.0, min(float(x), session.viewport["width"]))
    y = max(0.0, min(float(y), session.viewport["height"]))
    await session.page.mouse.click(x, y)


async def scroll(session: Session, dy: float) -> None:
    if session.status != "needs_user" or session.page is None:
        raise DatanodesError("This check is no longer waiting.")
    await session.page.mouse.wheel(0, max(-2000.0, min(float(dy), 2000.0)))


def cancel(session: Session) -> None:
    if session.status not in ("resolved", "failed"):
        session.set("failed", error="Cancelled.")


def new_browser():
    """The image's Firefox, as an async context manager (ImportError if missing)."""
    from invisible_playwright.async_api import InvisiblePlaywright

    # Same launch settings as Byparr, which gets through Cloudflare here.
    return InvisiblePlaywright(
        headless=True,
        humanize=True,
        locale=os.environ.get("BROWSER_LOCALE", "en-US"),
        timezone=os.environ.get("BROWSER_TIMEZONE", "Etc/UTC"),
        extra_prefs={
            "browser.tabs.remote.useCrossOriginOpenerPolicy": False,
            "browser.tabs.remote.useCrossOriginEmbedderPolicy": False,
        },
    )


async def _run(session: Session) -> None:
    try:
        firefox = new_browser()
    except ImportError:
        session.set("failed", error="The DataNodes resolver is not installed in this image.")
        return

    holding_lock = True
    retry = False
    await _AUTO_LOCK.acquire()
    try:
        session.set("auto")
        async with firefox as browser:
            context = await browser.new_context(viewport=VIEWPORT)
            page = await context.new_page()
            session.page = page
            session.launched = True

            # Ads open extra tabs; close anything that isn't our page.
            context.on("page", lambda p: asyncio.ensure_future(p.close()) if p is not page else None)

            downloads: list = []
            page.on("download", lambda download: downloads.append(download))
            await page.goto(session.url, wait_until="domcontentloaded", timeout=60_000)

            # Look at the page each tick and take whichever step it shows. The
            # order of pages (Cloudflare interstitial, countdown, check, wait)
            # varies, and the user may click anything while it waits for them.
            auto_deadline = time.time() + AUTO_SECONDS
            clicked_free = 0.0
            ticked = 0.0
            last_step = ""
            while not downloads:
                if session.status == "failed":
                    return
                now = time.time()
                if session.status == "auto" and now > auto_deadline:
                    if session.auto_only:
                        raise DatanodesError("DataNodes' check did not pass on its own.")
                    if sum(1 for s in _SESSIONS.values() if s.status == "needs_user" and s.kind == "datanodes") >= MAX_WAITING:
                        raise DatanodesError("Too many DataNodes checks are already waiting for you.")
                    session.set("needs_user", needs_user_since=now)
                    _AUTO_LOCK.release()
                    holding_lock = False
                    log.info("DataNodes check for %s needs the user", session.url)
                if session.status == "needs_user" and now > session.needs_user_since + MANUAL_SECONDS:
                    raise DatanodesError("Nobody solved the DataNodes check in time.")

                step = await _step(page)
                if step != last_step:
                    log.info("DataNodes %s: %s", session.id, step)
                    last_step = step
                if step == "gone":
                    raise DatanodesError("DataNodes says the file is gone.")
                if step == "free" and now - clicked_free > 8:
                    clicked_free = now
                    await _click_button(page, r"free download")
                elif step == "continue":
                    await _click_button(page, r"^\s*continue")
                elif step == "check" and session.status == "auto" and now - ticked > 4:
                    ticked = now
                    await _tick_turnstile(page)
                await page.wait_for_timeout(1_500)

            download = downloads[0]
            direct = download.url
            await download.cancel()
        if not direct or is_datanodes_url(direct):
            raise DatanodesError("DataNodes did not hand over a file link.")
        session.page = None
        _remember(session.url, direct)
        session.set("resolved", direct_url=direct)
        log.info("Resolved DataNodes link %s", session.url)
    except DatanodesError as error:
        session.page = None
        session.set("failed", error=str(error))
    except Exception as error:  # noqa: BLE001 - browser/page failures of any kind
        session.page = None
        log.warning("DataNodes resolve failed for %s: %s", session.url, error)
        # A busy disk can make the browser miss its start-up deadline; by the
        # second try its files are usually cached.
        retry = not session.launched and session.launch_retries < 1 and session.status != "failed"
        if not retry:
            session.set("failed", error=f"DataNodes page failed: {type(error).__name__}: {str(error)[:200]}")
    finally:
        if holding_lock:
            _AUTO_LOCK.release()
    if retry:
        session.launch_retries += 1
        await _run(session)


TURNSTILE_INPUT = 'input[name="cf-turnstile-response"]'
_GONE_RE = re.compile(r"file (?:not found|was deleted|has been removed)", re.I)


async def _enabled_button(page, pattern: str) -> bool:
    """A visible, clickable button or link whose text matches (locators only)."""
    button = page.locator("button, a").filter(has_text=re.compile(pattern, re.I)).first
    try:
        if not await button.count() or not await button.is_visible():
            return False
        if await button.get_attribute("aria-disabled", timeout=1_000) == "true":
            return False
        return await button.is_enabled(timeout=1_000)
    except Exception:  # noqa: BLE001 - page changing under us
        return False


async def _step(page) -> str:
    """What the page wants next. Reads through locators only: running a script
    in the page resets Cloudflare's check (and makes this page reload itself)."""
    try:
        if await page.get_by_text(_GONE_RE).count():
            return "gone"
        if await _enabled_button(page, r"free download"):
            return "free"
        if await _enabled_button(page, r"^\s*continue"):
            return "continue"
        if await page.locator(TURNSTILE_INPUT).count():
            return "check"
    except Exception:  # noqa: BLE001 - navigating between pages
        pass
    return "wait"


async def _click_button(page, pattern: str) -> None:
    try:
        await page.locator("button, a").filter(has_text=re.compile(pattern, re.I)).first.click(timeout=5_000)
    except Exception:  # noqa: BLE001 - re-rendered under us; next tick retries
        pass


async def _tick_turnstile(page) -> None:
    """Click the check's box the way Byparr does.

    The box sits in a closed shadow root, so measure the widget around the
    hidden response input and click 25 px in, half way down. Skip if Turnstile
    has already answered.
    """
    token = page.locator(TURNSTILE_INPUT)
    try:
        if await token.count() and await token.first.input_value(timeout=1_000):
            return
    except Exception:  # noqa: BLE001
        pass
    for depth in (1, 2, 3, 4):
        widget = page.locator(f"{TURNSTILE_INPUT} >> xpath=ancestor::div[{depth}]")
        try:
            if not await widget.count():
                continue
            box = await widget.first.bounding_box(timeout=1_000)
        except Exception:  # noqa: BLE001
            continue
        if box and box["width"] > 40 and 20 < box["height"] < 120:
            await page.mouse.move(box["x"] + 25, box["y"] + box["height"] / 2)
            await page.mouse.down()
            await page.mouse.up()
            return
