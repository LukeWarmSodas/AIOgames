"""DataNodes link resolving, with a hand-off to the user when Cloudflare's check
won't pass on its own.

- POST /api/datanodes/sessions          start resolving a link; waits until it is
                                        resolved, failed, or needs the user
- GET  /api/datanodes/sessions/{id}     status (Next polls while the user solves)
- GET  /api/datanodes/pending           checks waiting for the user (the UI)
- GET  /api/datanodes/sessions/{id}/screen   live JPEG of the page
- POST /api/datanodes/sessions/{id}/click    forward a click {x, y} in page pixels
- POST /api/datanodes/sessions/{id}/cancel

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
    if wait > 0 and session.status == "needs_user":
        # Long-poll: return as soon as the user's check finishes.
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


@router.post("/sessions/{session_id}/cancel")
async def cancel(session_id: str) -> dict:
    dn.cancel(_session(session_id))
    return {"ok": True}
