"""Control surface for the built-in JDownloader.

Headless JD2 has no window, so the two things a person still has to do by hand,
adding premium accounts and solving captchas, are exposed here for the settings
page. Link dispatch and progress tracking stay in the Next app, which calls
JD2's loopback API directly.
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from ..auth import CurrentUser, get_current_user
from ..jd2.manager import Jd2Error, manager


def _admin(user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
    if not user.is_admin:
        raise HTTPException(403, "Not allowed")
    return user


router = APIRouter(prefix="/api/jd2", dependencies=[Depends(_admin)])


async def _call(path: str, *params):
    if not manager.enabled:
        raise HTTPException(503, "The built-in JDownloader is turned off.")
    try:
        return await manager.call(path, *params)
    except Jd2Error as error:
        raise HTTPException(502, str(error)) from error


class AccountIn(BaseModel):
    hoster: str = Field(min_length=1, max_length=200)
    username: str = Field(min_length=1, max_length=500)
    password: str = Field(min_length=1, max_length=500)


class CaptchaAnswer(BaseModel):
    answer: str = Field(min_length=1, max_length=2000)


@router.get("/status")
async def status() -> dict:
    return manager.status()


@router.post("/restart")
async def restart() -> dict:
    if not manager.enabled:
        raise HTTPException(503, "The built-in JDownloader is turned off.")
    await manager.restart()
    return manager.status()


@router.get("/hosters")
async def hosters() -> dict:
    return {"hosters": await _call("/accountsV2/listPremiumHoster") or []}


@router.get("/accounts")
async def accounts() -> dict:
    rows = await _call("/accountsV2/listAccounts", {
        "userName": True, "validUntil": True, "trafficLeft": True,
        "trafficMax": True, "enabled": True, "valid": True, "error": True, "status": True,
    })
    # `status` is the hoster's own text; the password is never part of a query.
    return {"accounts": [{**row, "uuid": str(row.get("uuid"))} for row in rows or []]}


@router.post("/accounts")
async def add_account(body: AccountIn) -> dict:
    # Success only means JD2 stored it; validity shows up in the list shortly after.
    await _call("/accountsV2/addAccount", body.hoster, body.username, body.password)
    return {"ok": True}


@router.delete("/accounts/{account_id}")
async def remove_account(account_id: int) -> dict:
    await _call("/accountsV2/removeAccounts", [account_id])
    return {"ok": True}


@router.get("/captchas")
async def captchas() -> dict:
    jobs = []
    for job in await _call("/captcha/list") or []:
        item = {
            "id": str(job.get("id")),
            "hoster": job.get("hoster"),
            "type": job.get("type") or job.get("captchaCategory"),
            "explain": job.get("explain"),
            "link": job.get("link"),
            "image": None,
        }
        # Only picture captchas can be answered here. Browser challenges
        # (reCAPTCHA and friends) return a JSON payload instead of an image.
        try:
            payload = await manager.call("/captcha/get", job.get("id"))
        except Jd2Error:
            payload = None
        if isinstance(payload, str) and payload.startswith("data:image/"):
            item["image"] = payload
        jobs.append(item)
    return {"captchas": jobs}


@router.post("/captchas/{captcha_id}/solve")
async def solve_captcha(captcha_id: int, body: CaptchaAnswer) -> dict:
    return {"ok": bool(await _call("/captcha/solve", captcha_id, body.answer))}


@router.post("/captchas/{captcha_id}/skip")
async def skip_captcha(captcha_id: int) -> dict:
    return {"ok": bool(await _call("/captcha/skip", captcha_id, "SINGLE"))}


_PACKAGE_FIELDS = {
    "name": True, "status": True, "bytesLoaded": True, "bytesTotal": True,
    "finished": True, "running": True, "speed": True, "eta": True, "saveTo": True,
}


def _download_row(package: dict) -> dict:
    total, loaded = package.get("bytesTotal") or 0, package.get("bytesLoaded") or 0
    finished = bool(package.get("finished"))
    return {
        "id": str(package.get("uuid")),
        "name": package.get("name") or "Unnamed",
        "state": "finished" if finished else "downloading" if package.get("running") else "waiting",
        "status": package.get("status") or "",
        "bytesLoaded": loaded,
        "bytesTotal": total,
        "speed": package.get("speed") or 0,
        "eta": package.get("eta") or 0,
        "saveTo": package.get("saveTo") or "",
    }


@router.get("/downloads")
async def downloads() -> dict:
    """Everything JD2 holds, whether or not the game is tracked.

    Links sit in the linkgrabber while JD2 looks them up, so those are listed
    too; otherwise a fresh send is invisible for its first several seconds.
    """
    packages = await _call("/downloadsV2/queryPackages", _PACKAGE_FIELDS) or []
    pending = await _call("/linkgrabberv2/queryPackages", {
        "name": True, "bytesTotal": True, "saveTo": True,
        "availableOnlineCount": True, "availableOfflineCount": True,
    }) or []

    # JD2 silently parks links for a file it already has, mirrors included.
    owned: set[str] = set()
    waiting: dict[str, set[str]] = {}
    if pending and packages:
        fields = {"name": True, "packageUUID": True}
        owned = {link.get("name") for link in await _call("/downloadsV2/queryLinks", fields) or []}
        for link in await _call("/linkgrabberv2/queryLinks", fields) or []:
            waiting.setdefault(str(link.get("packageUUID")), set()).add(link.get("name"))

    def describe(package: dict) -> tuple[str, str]:
        names = waiting.get(str(package.get("uuid")))
        if names and names <= owned:
            return "duplicate", "JDownloader already has this file in its list"
        if package.get("offlineCount") and not package.get("onlineCount"):
            return "unavailable", "No working links found"
        return "checking", "Getting links ready"

    rows = [
        {
            "id": f"pending-{package.get('uuid')}",
            "name": package.get("name") or "Unnamed",
            "state": describe(package)[0],
            "status": describe(package)[1],
            "bytesLoaded": 0,
            "bytesTotal": package.get("bytesTotal") or 0,
            "speed": 0,
            "eta": 0,
            "saveTo": package.get("saveTo") or "",
        }
        for package in pending
    ]
    return {"downloads": rows + [_download_row(package) for package in reversed(packages)]}
