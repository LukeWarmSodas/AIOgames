"""DataNodes link resolving, with a hand-off to the user when Cloudflare's check
won't pass on its own.

- POST /api/datanodes/sessions          start resolving a link; waits until it is
                                        resolved, failed, or needs the user
- GET  /api/datanodes/sessions/{id}     status (Next polls while the user solves)
- GET  /api/datanodes/pending           checks waiting for the user (the UI)
- GET  /api/datanodes/sessions/{id}/screen   live JPEG of the page
- POST /api/datanodes/sessions/{id}/click    forward a click {x, y} in page pixels
- POST /api/datanodes/sessions/{id}/scroll   forward a scroll {dy} in page pixels
- POST /api/datanodes/sessions/{id}/cancel

BuzzHeavier and VikingFile links use the same sessions and the same auto-first
flow; only if a check won't pass on its own does the user step in here.

Reached only through the Next proxy or by Next itself (internal key). The NAS
build has a single user, so there is no per-user split.
"""

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from .. import datanodes as dn
from ..auth import require_internal_key

router = APIRouter(prefix="/api/datanodes", dependencies=[Depends(require_internal_key)])


class StartIn(BaseModel):
    url: str = Field(min_length=10, max_length=2000)
    title: str = Field(default="", max_length=300)
    wait_seconds: float = Field(default=dn.AUTO_SECONDS + 75, ge=0, le=600)


class ClickIn(BaseModel):
    x: float
    y: float


class ScrollIn(BaseModel):
    dy: float


def _session(session_id: str) -> dn.Session:
    session = dn.get_session(session_id)
    if not session:
        raise HTTPException(404, "That DataNodes check no longer exists.")
    return session


@router.post("/sessions")
async def start(body: StartIn) -> dict:
    if not dn.resolver_enabled():
        raise HTTPException(503, "The DataNodes resolver is turned off (DATANODES_RESOLVER=false).")
    try:
        session = await dn.start_session(body.url, body.title)
    except dn.DatanodesError as error:
        raise HTTPException(400, str(error)) from error
    return (await dn.wait_for(session, body.wait_seconds)).public()


@router.get("/sessions/{session_id}")
async def status(session_id: str, wait: float = 0) -> dict:
    session = _session(session_id)
    if wait > 0 and session.status in ("starting", "auto", "needs_user"):
        # Long-poll: return as soon as the session moves on.
        import asyncio
        event = session.changed
        try:
            await asyncio.wait_for(event.wait(), timeout=min(wait, 60))
        except asyncio.TimeoutError:
            pass
    return session.public()


@router.get("/pending")
async def pending() -> dict:
    return {"checks": dn.sessions_needing_user(), "viewport": dn.VIEWPORT}


@router.get("/sessions/{session_id}/screen")
async def screen(session_id: str) -> Response:
    try:
        image = await dn.screenshot(_session(session_id))
    except dn.DatanodesError as error:
        raise HTTPException(409, str(error)) from error
    return Response(image, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@router.post("/sessions/{session_id}/click")
async def click(session_id: str, body: ClickIn) -> dict:
    try:
        await dn.click(_session(session_id), body.x, body.y)
    except dn.DatanodesError as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}


@router.post("/sessions/{session_id}/scroll")
async def scroll(session_id: str, body: ScrollIn) -> dict:
    try:
        await dn.scroll(_session(session_id), body.dy)
    except dn.DatanodesError as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}


@router.post("/sessions/{session_id}/cancel")
async def cancel(session_id: str) -> dict:
    dn.cancel(_session(session_id))
    return {"ok": True}


# --- Local file relay for JD2 ------------------------------------------------
#
# Cloudflare in front of DataNodes' file servers blocks JD2's Java connection
# fingerprint ("Blocked by Cloudflare Site-Protection") while Python's requests
# get through. So JD2 downloads from this endpoint on 127.0.0.1 and the backend
# fetches upstream, passing Range through so JD2 can resume and use chunks.
# No internal key (JD2 can't send one); only loopback callers are served. After
# a restart the direct link comes from disk, or is resolved again from the path.

import httpx  # noqa: E402
from fastapi import Request  # noqa: E402
from fastapi.responses import StreamingResponse  # noqa: E402
from starlette.background import BackgroundTask  # noqa: E402

file_router = APIRouter(prefix="/api/datanodes/file")

_PASS_HEADERS = ("content-length", "content-range", "accept-ranges", "content-type", "content-disposition", "last-modified", "etag")
_client: httpx.AsyncClient | None = None


def _http() -> httpx.AsyncClient:
    global _client  # noqa: PLW0603
    if _client is None:
        _client = httpx.AsyncClient(
            follow_redirects=True,
            timeout=httpx.Timeout(30.0, read=120.0),
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=8),
        )
    return _client


async def _open_upstream(code: str, name: str, method: str, range_header: str | None) -> httpx.Response:
    direct = dn.cached_direct(code)
    if not direct:
        try:
            direct = await dn.refresh_direct(code, name)
        except dn.DatanodesError as error:
            raise HTTPException(502, str(error)) from error
    headers = {"User-Agent": "Mozilla/5.0", **({"Range": range_header} if range_header else {})}
    for attempt in range(2):
        request = _http().build_request(method, direct, headers=headers)
        try:
            response = await _http().send(request, stream=True)
        except httpx.HTTPError as error:
            if attempt:
                raise HTTPException(502, f"DataNodes file server unreachable: {error}") from error
            response = None
        if response is not None and response.status_code < 400:
            return response
        if response is not None:
            await response.aclose()
            if attempt or response.status_code not in (401, 403, 404, 410, 429, 503):
                raise HTTPException(response.status_code, "DataNodes file server refused the download.")
        # The direct link expired (or never worked): get a new one and retry once.
        try:
            direct = await dn.refresh_direct(code, name, stale=direct)
        except dn.DatanodesError as error:
            raise HTTPException(502, str(error)) from error
    raise HTTPException(502, "DataNodes file server refused the download.")


@file_router.api_route("/{code}/{name}", methods=["GET", "HEAD"])
async def relay(code: str, name: str, request: Request):
    # The Next proxy also connects from loopback but always adds the internal
    # key; JD2 never does. Browsers must not reach this through the proxy.
    if request.headers.get("x-aio-internal-key") or not request.client or request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "Only the built-in JDownloader may use this.")
    upstream = await _open_upstream(code, name, request.method, request.headers.get("range"))
    headers = {k: v for k, v in upstream.headers.items() if k.lower() in _PASS_HEADERS}
    headers.setdefault("content-disposition", f'attachment; filename="{name}"')
    if request.method == "HEAD":
        await upstream.aclose()
        return Response(status_code=upstream.status_code, headers=headers)
    return StreamingResponse(
        upstream.aiter_raw(1 << 20),
        status_code=upstream.status_code,
        headers=headers,
        background=BackgroundTask(upstream.aclose),
    )
