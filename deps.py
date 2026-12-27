import os
import threading
from secrets import compare_digest

from fastapi import HTTPException, Header
from postgrest.exceptions import APIError
from supabase import create_client

from config import ADMIN_PASSWORD

_thread_local = threading.local()


def get_supabase():
    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")

    if not service_key:
        raise RuntimeError("SUPABASE_SERVICE_ROLE_KEY is missing from environment")

    url = os.getenv("SUPABASE_URL")
    config = (url, service_key)
    client = getattr(_thread_local, "supabase_client", None)
    if client is None or getattr(_thread_local, "supabase_config", None) != config:
        client = create_client(url, service_key)
        _thread_local.supabase_client = client
        _thread_local.supabase_config = config
    return client


def is_definitive_insert_rejection(exc: Exception | None) -> bool:
    # Only explicit PostgreSQL constraint and permission failures establish
    # that the insert rolled back. Gateway statuses and transport errors do not.
    return isinstance(exc, APIError) and exc.code in (
        "23502", "23503", "23505", "23514", "23P01", "42501",
    )


def count_rows(supabase, table: str, filters=(), media_kind: str | None = None) -> int:
    """Count rows through PostgREST without downloading them."""
    query = supabase.table(table).select("id", count="exact", head=True)
    for column, value in filters:
        query = query.eq(column, value)
    if media_kind:
        query = query.like("content_type", f"{media_kind}/%")
    result = query.execute()
    if result.count is None:
        raise RuntimeError("Supabase did not return a count")
    return result.count


def require_admin(x_admin_password: str = Header(None)):
    # Folosit ca dependency FastAPI (Depends(require_admin)) în locul
    # verificării manuale repetate în fiecare endpoint de admin.
    if (
        not ADMIN_PASSWORD
        or not x_admin_password
        or not compare_digest(x_admin_password, ADMIN_PASSWORD)
    ):
        raise HTTPException(status_code=401, detail="Unauthorized")
