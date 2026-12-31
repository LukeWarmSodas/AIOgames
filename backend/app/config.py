"""Runtime configuration, read from the environment.

Shares the same variables as the Node app where they overlap (SQLITE_PATH, the
JD2/qBittorrent/library settings) so a single stack.env drives both.
"""

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # The database file the Node app creates and writes. The default is where
    # Node puts it when it runs from the repository root.
    sqlite_path: str = str(Path(__file__).resolve().parents[2] / "data" / "db" / "aiogames.db")

    # Shared secret the Next middleware sends with every proxied request. FastAPI
    # rejects any request without it, so the trusted x-aio-user-* headers cannot
    # be spoofed by anything that reaches the backend directly. Must match the
    # value given to the Next container, and the backend port must stay
    # unpublished.
    internal_api_secret: str = ""

    # NAS build: no accounts. Requests carrying the internal key but no user act
    # as the one shared library profile (see owner.py). Leave off wherever people
    # sign in, or an unauthenticated request would be treated as the owner.
    single_user: bool = False

    # Bind host/port for uvicorn. Kept off the published port list in compose.
    host: str = "0.0.0.0"
    port: int = 8000

    # Loosen only for local dev where the Next proxy/secret is not in front.
    allow_unauthenticated: bool = False


@lru_cache
def get_settings() -> Settings:
    return Settings()
