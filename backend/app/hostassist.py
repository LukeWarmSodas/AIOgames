"""BuzzHeavier and VikingFile: the user clicks, AIOgames catches the link.

Opens the host's page in the image's Firefox and shows it to the user in a small
window (the same live picture and click forwarding as the DataNodes hand-off).
Nothing is clicked or solved here: the user presses the button or ticks the
check themselves. This only listens for the reply carrying the file link:

- BuzzHeavier answers its download / copy-link button with an `HX-Redirect` header.
- VikingFile answers its finished check with JSON `{"link": "https://..."}`.

The browser is closed before the file itself starts downloading there.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from urllib.parse import unquote, urljoin, urlsplit

from . import datanodes as dn

log = logging.getLogger("aiogames.hostassist")

_HOSTS = (
    ("BuzzHeavier", re.compile(r"^https?://(?:www\.)?(?:buzzheavier\.com|bzzhr\.(?:co|to))/(?:f/)?[a-z0-9]{8,}/?(?:[?#]|$)", re.I)),
    ("VikingFile", re.compile(r"^https?://(?:www\.)?vikingfile\.com/f/[a-z0-9]+", re.I)),
)

# Small enough to stay readable in the pop-up window.
VIEWPORT = {"width": 900, "height": 700}

# One browser per open page; further links queue until one is done.
_SLOTS = asyncio.Semaphore(dn.MAX_WAITING)


def host_for(url: str) -> str | None:
    return next((name for name, pattern in _HOSTS if pattern.match((url or "").strip())), None)


async def _link_in(response, host: str) -> str | None:
    """The file link, if this reply from the host's own page carries one."""
    if host == "BuzzHeavier":
        if not urlsplit(response.url).path.endswith("/download"):
            return None
        link = (await response.all_headers()).get("hx-redirect", "")
    else:
        parts = urlsplit(response.url)
        if response.request.method != "POST" or not re.fullmatch(r"(?:www\.)?vikingfile\.com", parts.netloc, re.I) \
                or not parts.path.startswith("/f/"):
            return None
        body = await response.json()
        link = body.get("link", "") if isinstance(body, dict) else ""
    link = urljoin(response.url, link) if link else ""
    return link if urlsplit(link).scheme == "https" else None


async def run(session: dn.Session) -> None:
    try:
        async with _SLOTS:
            if session.status != "failed":  # cancelled while queued
                await _run(session)
    except dn.DatanodesError as error:
        session.set("failed", error=str(error))
    except ImportError:
        session.set("failed", error="The built-in browser is not installed in this image.")
    except Exception as error:  # noqa: BLE001 - browser/page failures of any kind
        log.warning("%s page failed for %s: %s", session.host, session.url, error)
        if session.status not in ("failed", "resolved"):
            session.set("failed", error=f"{session.host} page failed: {type(error).__name__}: {str(error)[:200]}")
    finally:
        session.page = None


async def _run(session: dn.Session) -> None:
    async with dn.new_browser() as browser:
        context = await browser.new_context(viewport=session.viewport)
        page = await context.new_page()
        found: list[str] = []
        reading: set[asyncio.Task] = set()

        async def read(response) -> None:
            try:
                link = await _link_in(response, session.host)
            except Exception:  # noqa: BLE001 - not JSON, or the page moved on
                return
            if link:
                found.append(link)

        def on_response(response) -> None:
            task = asyncio.ensure_future(read(response))
            reading.add(task)
            task.add_done_callback(reading.discard)

        page.on("response", on_response)
        # Same link, should the browser get as far as starting the file.
        page.on("download", lambda download: found.append(download.url))
        # Ads open extra tabs; close anything that isn't our page.
        context.on("page", lambda p: asyncio.ensure_future(p.close()) if p is not page else None)

        # Show the page from the start, so the window opens while it loads.
        session.page = page
        session.set("needs_user", needs_user_since=time.time())
        await page.goto(session.url, wait_until="domcontentloaded", timeout=60_000)

        name = ""
        while not found:
            if session.status == "failed":
                return
            if time.time() > session.needs_user_since + dn.MANUAL_SECONDS:
                raise dn.DatanodesError(f"The {session.host} page was left open too long.")
            if page.is_closed():
                raise dn.DatanodesError(f"The {session.host} page closed itself.")
            try:
                name = await page.title() or name
            except Exception:  # noqa: BLE001 - navigating
                pass
            await page.wait_for_timeout(500)

        session.page = None
        # VikingFile's link ends in the file name; BuzzHeavier's page title is it.
        last = unquote(urlsplit(found[0]).path.rsplit("/", 1)[-1])
        file_name = last if re.search(r"\.[a-z0-9]{2,4}$", last, re.I) else name
        session.set("resolved", direct_url=found[0], file_name=file_name[:300])
        log.info("Got the %s file link for %s", session.host, session.url)
