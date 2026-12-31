"""GET /api/tracking — the user's tracked games with library matches.

Port of the GET handler in src/app/api/tracking/route.ts. POST/DELETE stay on
the Next route for now; the middleware only proxies GET here (method-aware
allowlist), so adding/removing games is untouched until those are ported.
"""

from fastapi import APIRouter, Depends

from ..auth import CurrentUser, get_current_user
from ..library_matching import build_library_match_map
from ..store import find_documents

router = APIRouter()

# Same field set the Node route selected — kept in lockstep with the TrackedGame
# interface in src/app/tracking/page.tsx.
_FIELDS = frozenset(
    (
        "_id",
        "gameId", "title", "originalTitle", "cleanedTitle", "priority", "source",
        "image", "description", "gameLink", "lastKnownVersion", "steamAppId",
        "steamName", "steamVerified", "buildNumberVerified",
        "currentBuildNumber", "buildNumberSource", "versionNumberVerified",
        "currentVersionNumber", "versionNumberSource", "lastVersionDate",
        "dateAdded", "lastChecked", "notificationsEnabled", "checkFrequency",
        "updateHistory", "latestApprovedUpdate", "hasNewUpdate", "newUpdateSeen",
        "isActive",
    )
)


@router.get("/api/tracking")
async def list_tracking(user: CurrentUser = Depends(get_current_user)) -> dict:
    # Scoped to the signed-in user, matching the public Next route
    # (src/app/api/tracking/route.ts GET: `userId: user.id`). The backend was
    # first written against the NAS build, whose getCurrentUser returns a single
    # shared owner profile; the public build is per-user, so an owner-scoped read
    # here hid every non-owner account's own tracked games.
    docs = await find_documents(
        """
        SELECT doc FROM trackedgames
        WHERE (user_id = ? OR json_extract(doc, '$.userId') = ?) AND is_active = 1
        ORDER BY json_extract(doc, '$.dateAdded."$date"') DESC, seq
        """,
        [user.id, user.id],  # some old rows hold the id as plain text
    )
    rows = [{key: value for key, value in doc.items() if key in _FIELDS} for doc in docs]

    matches = await build_library_match_map(rows)

    games = []
    for row in rows:
        games.append({**row, "libraryMatch": matches.get(row["_id"]) or None})

    return {"games": games}
