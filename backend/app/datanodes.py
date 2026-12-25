"""Turn a file-host page link into the direct link JD2 can download.

Three hosts hide the file behind page scripts a plain HTTP replay can't follow,
so this drives a real browser (invisible_playwright, the stealth Firefox Byparr
uses). Like Byparr it never runs scripts in the page (that resets Cloudflare's
check); it only reads the page through locators and clicks with the mouse.

- DataNodes   two pages of buttons (countdown + "Continue", then a Cloudflare
              Turnstile and "Free download"); the direct link arrives as a
              download. JD2 can't fetch it (Cloudflare in front of DataNodes'
              file servers blocks JD2's Java TLS), so it goes through a loopback
              relay (routers/datanodes.py).
- BuzzHeavier one "Download File" button; the direct link comes back in an
              HX-Redirect header. No Turnstile. JD2 fetches it directly.
- VikingFile  a Cloudflare Turnstile; once it passes, the page POSTs the token
              and gets JSON {"link": ...}. JD2 fetches it directly.

Each link gets a session. It first tries to get through on its own, one browser
at a time. If a Cloudflare check won't pass, the session stays open as
"needs_user": AIOgames shows a live picture of the page and forwards the user's
clicks, so they can tick the box themselves; BuzzHeavier has no check, so it
resolves without anyone. Once resolved it reports the direct link.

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
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable, Optional
from urllib.parse import quote, unquote, urljoin, urlsplit

log = logging.getLogger("aiogames.datanodes")

_DATANODES_RE = re.compile(r"^https?://(?:www\.)?datanodes\.to/[a-z0-9]{8,}", re.I)
_BUZZHEAVIER_RE = re.compile(r"^https?://(?:www\.)?(?:buzzheavier\.com|bzzhr\.(?:co|to))/(?:f/)?[a-z0-9]{8,}/?(?:[?#]|$)", re.I)
_VIKINGFILE_RE = re.compile(r"^https?://(?:www\.)?vikingfile\.com/f/[a-z0-9]+", re.I)


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


AUTO_SECONDS = _env_int("DATANODES_AUTO_SECONDS", 75)          # own attempt (a clean run takes ~30 s)
MANUAL_SECONDS = _env_int("DATANODES_MANUAL_MINUTES", 15) * 60  # how long a session waits for the user
MAX_WAITING = _env_int("DATANODES_MAX_WAITING", 2)              # browsers kept open for the user
VIEWPORT = {"width": 1280, "height": 900}
# Small enough to stay readable in the hand-off window.
ASSIST_VIEWPORT = {"width": 900, "height": 700}
_STEP_MS = 1_000  # how often the auto loop looks at the page and clicks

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
    kind: str = "datanodes"  # "datanodes": fetched through the relay; "assist": direct link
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

# Saved Firefox profiles for the assisted hosts, so cookies from a check the
# user passed are still there next time, as in any normal browser.
_PROFILES = Path(
    os.environ.get("BROWSER_PROFILE_DIR") or Path(os.environ.get("JD2_HOME", "/data/jd2")).parent / "browser-profiles"
)


def _profile(host: str) -> Path:
    path = _PROFILES / host.lower()
    path.mkdir(parents=True, exist_ok=True)
    # Left behind if the container stopped with the page open; the host's lock
    # is held by the caller here, so nothing is using them.
    for name in ("lock", ".parentlock"):
        (path / name).unlink(missing_ok=True)
    return path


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
    return [s.public() for s in _SESSIONS.values() if s.status == "needs_user"]


def _prune() -> None:
    cutoff = time.time() - 3600
    for key in [k for k, s in _SESSIONS.items() if s.status in ("resolved", "failed") and s.created_at < cutoff]:
        _SESSIONS.pop(key, None)


def _waiting_count() -> int:
    return sum(1 for s in _SESSIONS.values() if s.status == "needs_user")


async def start_session(url: str, title: str = "", auto_only: bool = False) -> Session:
    """Start resolving a link in the background and return its session."""
    driver = driver_for(url)
    if driver is None:
        raise DatanodesError("Not a supported file link.")
    _prune()
    session = Session(
        id=secrets.token_urlsafe(9),
        url=url.strip(),
        title=title[:200],
        auto_only=auto_only,
        kind="datanodes" if driver.uses_relay else "assist",
        host=driver.name,
        viewport=dict(driver.viewport),
    )
    _SESSIONS[session.id] = session
    session.task = asyncio.create_task(_run(session))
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


def new_browser(profile_dir: Path | None = None):
    """The image's Firefox, as an async context manager (ImportError if missing).

    With `profile_dir` it yields a browser context that keeps its cookies and
    browser identity there; only one browser may use a profile at a time."""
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
            # Keeps saved profiles small.
            **({"browser.cache.disk.enable": False} if profile_dir else {}),
        },
        profile_dir=profile_dir,
    )


# --- Per-host drivers --------------------------------------------------------
#
# A driver says how one host behaves: how to spot the direct link, what to click
# each tick, whether JD2 needs the relay, and whether a saved cookie profile is
# kept. One harness (_run) drives the browser for all of them.

@dataclass(frozen=True)
class Driver:
    name: str
    url_re: re.Pattern
    step: Callable[["Session", object, dict], Awaitable[None]]
    uses_relay: bool = False
    profile: bool = False
    viewport: dict = field(default_factory=lambda: dict(VIEWPORT))
    # The direct link, if a reply from the host's page carries one (else None).
    link_from_response: Optional[Callable[[object], Awaitable[Optional[str]]]] = None


async def _datanodes_step(session: Session, page, state: dict) -> None:
    """DataNodes shows its pages in a varying order (Cloudflare interstitial,
    countdown + Continue, Turnstile, 5 s wait + Free download); take whichever
    step the page shows. Only the Turnstile is ticked automatically — during the
    hand-off the user ticks it, and we still click Continue/Free to finish."""
    step = await _step(page)
    if step != state.get("last_step"):
        log.info("DataNodes %s: %s", session.id, step)
        state["last_step"] = step
    now = time.time()
    if step == "gone":
        raise DatanodesError("DataNodes says the file is gone.")
    if step == "free" and now - state.get("clicked_free", 0.0) > 8:
        state["clicked_free"] = now
        await _click_button(page, r"free download")
    elif step == "continue":
        await _click_button(page, r"^\s*continue")
    elif step == "check" and session.status == "auto" and now - state.get("ticked", 0.0) > 4:
        state["ticked"] = now
        await _tick_turnstile(page)


async def _buzzheavier_step(session: Session, page, state: dict) -> None:
    """One click of the "Download File" button; its HX-Redirect reply carries
    the link (caught by link_from_response). There is no check to solve, so this
    clicks the button whenever it appears — even in the rare hand-off where
    Cloudflare wanted a human first, so the user only clears that and nothing
    else."""
    if state.get("clicked"):
        return
    if await _enabled_button(page, r"download file"):
        state["clicked"] = True
        await _click_button(page, r"download file")


async def _vikingfile_step(session: Session, page, state: dict) -> None:
    """Tick the Turnstile; when it passes, the page POSTs the token and gets the
    link back as JSON (caught by link_from_response). During the hand-off the
    user ticks it."""
    if session.status != "auto":
        return
    now = time.time()
    if now - state.get("ticked", 0.0) > 4:
        state["ticked"] = now
        await _tick_turnstile(page)


async def _buzzheavier_link(response) -> str | None:
    if not urlsplit(response.url).path.endswith("/download"):
        return None
    link = (await response.all_headers()).get("hx-redirect", "")
    link = urljoin(response.url, link) if link else ""
    return link if urlsplit(link).scheme == "https" else None


async def _vikingfile_link(response) -> str | None:
    # VikingFile 302s its /f/ links to a mirror domain (e.g. vik1ngf1le.online)
    # that rotates, so match the reveal by shape rather than host: a POST to
    # /f/<id> whose JSON carries the direct link. The browser only ever has the
    # VikingFile page open (ad tabs are closed), so nothing else posts there.
    if response.request.method != "POST" or not urlsplit(response.url).path.startswith("/f/"):
        return None
    body = await response.json()
    link = body.get("link", "") if isinstance(body, dict) else ""
    link = urljoin(response.url, link) if link else ""
    return link if urlsplit(link).scheme == "https" else None


_DRIVERS: tuple[Driver, ...] = (
    Driver(name="DataNodes", url_re=_DATANODES_RE, step=_datanodes_step, uses_relay=True),
    Driver(
        name="BuzzHeavier", url_re=_BUZZHEAVIER_RE, step=_buzzheavier_step,
        profile=True, viewport=dict(ASSIST_VIEWPORT), link_from_response=_buzzheavier_link,
    ),
    Driver(
        name="VikingFile", url_re=_VIKINGFILE_RE, step=_vikingfile_step,
        profile=True, viewport=dict(ASSIST_VIEWPORT), link_from_response=_vikingfile_link,
    ),
)
_PROFILE_LOCKS: dict[str, asyncio.Lock] = {d.name: asyncio.Lock() for d in _DRIVERS if d.profile}


def driver_for(url: str) -> Driver | None:
    value = (url or "").strip()
    return next((d for d in _DRIVERS if d.url_re.match(value)), None)


@asynccontextmanager
async def _open_page(driver: Driver):
    """Yield a fresh page in the image's Firefox. Assisted hosts open a
    persistent context (their saved profile); DataNodes a throwaway one."""
    if driver.profile:
        async with new_browser(_profile(driver.name)) as context:
            page = context.pages[0] if context.pages else await context.new_page()
            await page.set_viewport_size(dict(driver.viewport))
            yield context, page
    else:
        async with new_browser() as browser:
            context = await browser.new_context(viewport=dict(driver.viewport))
            page = await context.new_page()
            yield context, page


async def _run(session: Session) -> None:
    driver = driver_for(session.url)
    if driver is None:
        session.set("failed", error="Not a supported file link.")
        return

    holding_auto = False
    retry = False
    # Same host can't open two browsers on one saved profile at once.
    profile_lock = _PROFILE_LOCKS.get(driver.name) if driver.profile else None
    try:
        async with (profile_lock or nullcontext()):
            if session.status == "failed":  # cancelled while queued
                return
            await _AUTO_LOCK.acquire()
            holding_auto = True
            session.set("auto")

            found: list[str] = []
            reading: set[asyncio.Task] = set()
            async with _open_page(driver) as (context, page):
                session.page = page
                session.launched = True

                # Ads open extra tabs; close anything that isn't our page.
                context.on("page", lambda p: asyncio.ensure_future(p.close()) if p is not page else None)

                # The link may surface as a download; record it and cancel so
                # the headless browser never pulls the whole file.
                def on_download(download) -> None:
                    found.append(download.url)
                    asyncio.ensure_future(download.cancel())

                page.on("download", on_download)

                if driver.link_from_response is not None:
                    async def read(response) -> None:
                        try:
                            link = await driver.link_from_response(response)
                        except Exception:  # noqa: BLE001 - not JSON, or the page moved on
                            return
                        if link:
                            found.append(link)

                    def on_response(response) -> None:
                        task = asyncio.ensure_future(read(response))
                        reading.add(task)
                        task.add_done_callback(reading.discard)

                    page.on("response", on_response)

                await page.goto(session.url, wait_until="domcontentloaded", timeout=60_000)

                auto_deadline = time.time() + AUTO_SECONDS
                state: dict = {}
                name = ""
                while not found:
                    if session.status == "failed":
                        return
                    now = time.time()
                    if session.status == "auto" and now > auto_deadline:
                        if session.auto_only:
                            raise DatanodesError(f"{driver.name}'s check did not pass on its own.")
                        if _waiting_count() >= MAX_WAITING:
                            raise DatanodesError("Too many checks are already waiting for you.")
                        session.set("needs_user", needs_user_since=now)
                        if holding_auto:
                            _AUTO_LOCK.release()
                            holding_auto = False
                        log.info("%s check for %s needs the user", driver.name, session.url)
                    if session.status == "needs_user" and now > session.needs_user_since + MANUAL_SECONDS:
                        raise DatanodesError(f"Nobody solved the {driver.name} check in time.")
                    if page.is_closed():
                        raise DatanodesError(f"The {driver.name} page closed itself.")
                    try:
                        name = await page.title() or name
                    except Exception:  # noqa: BLE001 - navigating between pages
                        pass
                    await driver.step(session, page, state)
                    await page.wait_for_timeout(_STEP_MS)

                direct = found[0]
                session.page = None

            if not direct or (driver.uses_relay and is_datanodes_url(direct)):
                raise DatanodesError(f"{driver.name} did not hand over a file link.")
            if driver.uses_relay:
                _remember(session.url, direct)
                session.set("resolved", direct_url=direct)
            else:
                # VikingFile's link ends in the file name; otherwise fall back
                # to the page title (BuzzHeavier names the tab after the file).
                last = unquote(urlsplit(direct).path.rsplit("/", 1)[-1])
                file_name = last if re.search(r"\.[a-z0-9]{2,4}$", last, re.I) else name
                session.set("resolved", direct_url=direct, file_name=file_name[:300])
            log.info("Resolved %s link %s", driver.name, session.url)
    except DatanodesError as error:
        session.page = None
        session.set("failed", error=str(error))
    except ImportError:
        session.page = None
        session.set("failed", error="The browser resolver is not installed in this image.")
    except Exception as error:  # noqa: BLE001 - browser/page failures of any kind
        session.page = None
        log.warning("%s resolve failed for %s: %s", driver.name, session.url, error)
        # A busy disk can make the browser miss its start-up deadline; by the
        # second try its files are usually cached.
        retry = not session.launched and session.launch_retries < 1 and session.status != "failed"
        if not retry:
            session.set("failed", error=f"{driver.name} page failed: {type(error).__name__}: {str(error)[:200]}")
    finally:
        if holding_auto:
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
