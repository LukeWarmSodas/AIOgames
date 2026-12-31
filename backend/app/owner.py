"""Resolve the single owner profile the app scopes data to.

The Node app's getCurrentUser returns getLocalProfile() — a single NAS-wide
owner identity — for its data routes, so tracked games are owned by that owner's
_id regardless of which NextAuth user is signed in. To keep the backend's reads
identical we resolve the same owner here.

This is read-only: unlike the Node version it never creates or promotes a user
(seeding stays in the Node startup path). It just finds the id, cached for the
process lifetime.
"""

from __future__ import annotations

import os

from .store import find_document

_owner_id: str | None = None


async def _resolve_owner_id() -> str:
    configured = (os.environ.get("LOCAL_PROFILE_EMAIL") or "").strip().lower()

    user = None
    if configured:
        user = await find_document("SELECT doc FROM users WHERE email = ?", [configured])
    if user is None:
        # The oldest owner, else the oldest admin, else the oldest account.
        user = await find_document(
            """
            SELECT doc FROM users
            WHERE json_extract(doc, '$.banned') IS NOT 1
            ORDER BY CASE json_extract(doc, '$.role') WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                     json_extract(doc, '$.createdAt."$date"'), seq
            LIMIT 1
            """
        )

    if user is None:
        raise RuntimeError("No owner/admin user found to scope data to")

    return str(user["_id"])


async def get_owner_id() -> str:
    global _owner_id
    if _owner_id is None:
        _owner_id = await _resolve_owner_id()
    return _owner_id
