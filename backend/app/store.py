"""Read-only access to the SQLite database that the Node app owns.

Node creates the file, its tables and every migration
(src/lib/sqlite/schema.mjs). This side only looks things up, so it opens the
file read-only and never has to agree with Node about writes.

Rows hold one JSON document each. Dates are stored as {"$date": "<ISO>"} and ids
as {"$oid": "<hex>"}; both come out of here as plain strings, which is the form
the API returns them in.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any, Sequence

from .config import get_settings

# Keep in step with SCHEMA_VERSION in src/lib/sqlite/schema.mjs.
SCHEMA_VERSION = 1


class StoreUnavailable(RuntimeError):
    """The database is missing, not set up yet, or from another version."""


def _untag(value: dict[str, Any]) -> Any:
    if len(value) == 1:
        for tag in ("$oid", "$date"):
            if tag in value:
                return value[tag]
    return value


def decode(text: str) -> dict[str, Any]:
    return json.loads(text, object_hook=_untag)


def _connect() -> sqlite3.Connection:
    path = Path(get_settings().sqlite_path)
    if not path.is_file():
        # Normal for a moment at first start: Node creates it.
        raise StoreUnavailable(f"No database at {path} yet")
    connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5)
    try:
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        if version != SCHEMA_VERSION:
            raise StoreUnavailable(f"Database schema is version {version}, expected {SCHEMA_VERSION}")
    except BaseException:
        connection.close()
        raise
    return connection


def _query(sql: str, params: Sequence[Any]) -> list[dict[str, Any]]:
    with closing(_connect()) as connection:
        return [decode(doc) for (doc,) in connection.execute(sql, params)]


async def find_documents(sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
    """Runs a SELECT whose only column is `doc`, off the event loop."""
    return await asyncio.to_thread(_query, sql, params)


async def find_document(sql: str, params: Sequence[Any] = ()) -> dict[str, Any] | None:
    rows = await find_documents(sql, params)
    return rows[0] if rows else None


async def check() -> None:
    """Raises when the database cannot be read."""
    await find_documents("SELECT doc FROM appsettings LIMIT 1")
