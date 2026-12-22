"""Private beta feedback. Client reports are never verified weather observations."""
import hmac
import os
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

import psycopg
from fastapi import APIRouter, HTTPException, Request
from psycopg.types.json import Jsonb
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from backend.analog_engine import DATABASE_URL

router = APIRouter()
_SCHEMA_READY = False
SCHEMA = """
CREATE TABLE IF NOT EXISTS public.vigia_feedback (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    zone text NOT NULL,
    rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
    useful boolean,
    matched text,
    suggestion text NOT NULL,
    issue text NOT NULL,
    email text,
    forecast jsonb NOT NULL,
    bucket text NOT NULL
);
CREATE INDEX IF NOT EXISTS vigia_feedback_bucket ON public.vigia_feedback(bucket);
REVOKE ALL ON public.vigia_feedback FROM PUBLIC;
"""


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class Hour(Input):
    time: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")
    rain_mm: float = Field(ge=0, le=2000)
    gusts_kmh: float = Field(ge=0, le=600)
    weather_code: int | None = Field(default=None, ge=0, le=99)


class Context(Input):
    observed_at: AwareDatetime
    source: Literal["dashboard", "open-meteo"]
    hours: list[Hour] = Field(max_length=6)


class Feedback(Input):
    id: UUID
    zone: Literal["AMBA_OESTE", "AEP", "EZE", "CABA_NORTE"]
    rating: int = Field(strict=True, ge=1, le=5)
    useful: bool | None = None
    matched: Literal["yes", "partly", "no", "unknown"] | None = None
    suggestion: str = Field(default="", max_length=800)
    issue: str = Field(default="", max_length=800)
    email: str | None = Field(default=None, max_length=254, pattern=r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
    forecast: Context


@router.post("/api/v1/feedback")
def submit_feedback(data: Feedback, request: Request):
    if os.getenv("VERCEL_ENV") == "preview" or os.getenv("VIGIA_READ_ONLY") == "1":
        raise HTTPException(403, "Preview de solo lectura.")
    secret = os.getenv("REPORT_ADMIN_KEY", "").strip()
    if not secret:
        raise HTTPException(503, "Formulario no disponible.")
    check = request.headers.get("x-feedback-check")
    if check is not None and not hmac.compare_digest(check.encode(), secret.encode()):
        raise HTTPException(401, "No autorizado.")
    # Vercel sets the client address. Never persist a raw address.
    address = request.headers.get("x-real-ip") if os.getenv("VERCEL") else None
    address = address or (request.client.host if request.client else "unknown")
    hour = datetime.now(timezone.utc).strftime("%Y%m%d%H")
    bucket = hmac.digest(secret.encode(), f"feedback:{hour}:{address}".encode(), "sha256").hex()
    global _SCHEMA_READY
    try:
        with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
            if check is not None or not _SCHEMA_READY:
                conn.execute(SCHEMA)
                conn.commit()
                _SCHEMA_READY = True
            with conn.transaction(force_rollback=check is not None):
                conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (bucket,))
                count = conn.execute(
                    "SELECT count(*) FROM public.vigia_feedback WHERE bucket=%s", (bucket,)
                ).fetchone()[0]
                if count >= 8:
                    raise HTTPException(429, "Demasiados envíos. Probá más tarde.")
                conn.execute("""
                    INSERT INTO public.vigia_feedback
                    (id,zone,rating,useful,matched,suggestion,issue,email,forecast,bucket)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (id) DO NOTHING
                """, (data.id, data.zone, data.rating, data.useful, data.matched,
                      data.suggestion, data.issue, data.email, Jsonb(data.forecast.model_dump(mode="json")), bucket))
                if check is not None:
                    row = conn.execute("SELECT rating FROM public.vigia_feedback WHERE id=%s", (data.id,)).fetchone()
                    if row != (data.rating,):
                        raise HTTPException(503, "Error de verificación.")
            if check is not None:
                if conn.execute("SELECT 1 FROM public.vigia_feedback WHERE id=%s", (data.id,)).fetchone():
                    raise HTTPException(409, "Identificador existente.")
                return {"verified": True, "rolled_back": True}
    except psycopg.Error:
        raise HTTPException(503, "No pudimos guardar la opinión.") from None
    return {"saved": True}
