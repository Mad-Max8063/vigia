import json
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

import httpx
from dotenv import load_dotenv

load_dotenv()

GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions"
GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]
GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"

CACHE_TTL_SECONDS = 900  # 15 minutos por zona (protege cuota gratuita)
MIN_REFRESH_INTERVAL_SECONDS = 180  # Piso anti-abuso incluso con ?refresh=true

_AI_CACHE: Dict[str, tuple[float, Dict[str, Any]]] = {}

SYSTEM_INSTRUCTION = (
    "Sos meteorólogo operativo del AMBA (Argentina) redactando un parte táctico breve "
    "para el panel VigIA. Usá español de Argentina claro, sobrio y profesional, sin "
    "lunfardo ni exageraciones. Basate exclusivamente en los datos JSON recibidos: "
    "si el METAR o el nowcast 15m reportan lluvia/tormenta activa o inminente, priorizalo "
    "sobre modelos horarios en 0 mm. Respetá la fuente indicada en impact_evidence. "
    "Los umbrales meteorológicos no confirman eventos. No infieras probabilidades, demoras ni "
    "horas de impacto. Si PM2.5 > 35 o la visibilidad baja, mencionalo. "
    "Nunca inventes alertas oficiales del SMN; si hay riesgo de lluvia o tormenta, recordá "
    "confirmar alertas vigentes en smn.gob.ar/alertas."
)

RESPONSE_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "summary": {
            "type": "string",
            "description": "Diagnóstico meteorológico en 2 oraciones cortas (máximo 240 caracteres).",
        },
        "recommendation": {
            "type": "string",
            "description": "Recomendación práctica en 1 oración clara (máximo 150 caracteres).",
        },
    },
    "required": ["summary", "recommendation"],
}


def _extract_gemini_text(payload: Dict[str, Any]) -> Optional[str]:
    steps = payload.get("steps")
    if not isinstance(steps, list):
        return None
    chunks: list[str] = []
    for step in reversed(steps):
        if not isinstance(step, dict) or step.get("type") != "model_output":
            continue
        content = step.get("content")
        if isinstance(content, list):
            for item in content:
                if isinstance(item, dict) and item.get("type") == "text" and item.get("text"):
                    chunks.append(str(item["text"]))
        if chunks:
            break
    return "\n".join(chunks).strip() if chunks else None


def _parse_json_analysis(raw_text: str) -> Optional[tuple[str, str]]:
    text = raw_text.strip()
    if text.startswith("```"):
        text = text.strip("`").lstrip("json").strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    summary = str(parsed.get("summary") or "").strip()
    recommendation = str(parsed.get("recommendation") or "").strip()
    if not summary or not recommendation:
        return None
    return summary[:320], recommendation[:220]


async def _call_gemini(
    client: httpx.AsyncClient, prompt_text: str, api_key: str
) -> Optional[tuple[str, str, str]]:
    for model in GEMINI_MODELS:
        try:
            resp = await client.post(
                GEMINI_INTERACTIONS_URL,
                headers={"x-goog-api-key": api_key},
                json={
                    "model": model,
                    "store": False,
                    "system_instruction": SYSTEM_INSTRUCTION,
                    "input": prompt_text,
                    "response_format": RESPONSE_SCHEMA,
                    "generation_config": {
                        "temperature": 0.2,
                        "max_output_tokens": 240,
                    },
                },
                timeout=6.5,
            )
            if resp.status_code in (401, 403, 429):
                return None
            if resp.status_code != 200:
                continue
            raw_text = _extract_gemini_text(resp.json())
            if not raw_text:
                continue
            parsed = _parse_json_analysis(raw_text)
            if parsed:
                return parsed[0], parsed[1], model
        except (httpx.HTTPError, ValueError):
            continue
    return None


async def _call_groq(
    client: httpx.AsyncClient, prompt_text: str, api_key: str
) -> Optional[tuple[str, str, str]]:
    model = os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile").strip()
    try:
        resp = await client.post(
            GROQ_CHAT_URL,
            headers={"Authorization": f"Bearer {api_key}"},
            json={
                "model": model,
                "temperature": 0.2,
                "max_tokens": 240,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": SYSTEM_INSTRUCTION},
                    {
                        "role": "user",
                        "content": (
                            f"{prompt_text}\n\n"
                            'Respondé únicamente JSON válido con claves "summary" y "recommendation".'
                        ),
                    },
                ],
            },
            timeout=6.5,
        )
        if resp.status_code != 200:
            return None
        content = (
            resp.json()
            .get("choices", [{}])[0]
            .get("message", {})
            .get("content", "")
        )
        parsed = _parse_json_analysis(str(content))
        if parsed:
            return parsed[0], parsed[1], model
    except (httpx.HTTPError, ValueError, IndexError, KeyError):
        return None
    return None


async def generate_tactical_analysis(
    client: httpx.AsyncClient,
    zone_id: str,
    context: Dict[str, Any],
    force_refresh: bool = False,
) -> Optional[Dict[str, Any]]:
    """Genera el diagnóstico táctico redactado por Gemini (o Groq fallback) con caché 15 min."""
    now_mono = time.monotonic()
    cached = _AI_CACHE.get(zone_id)
    if cached:
        age = now_mono - cached[0]
        if age < CACHE_TTL_SECONDS and (not force_refresh or age < MIN_REFRESH_INTERVAL_SECONDS):
            return cached[1]

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    if not gemini_key and not groq_key:
        return None

    prompt_text = (
        "Generá el diagnóstico táctico en JSON para esta lectura meteorológica en vivo:\n"
        + json.dumps(context, ensure_ascii=False)
    )

    result: Optional[tuple[str, str, str]] = None
    provider = ""

    if gemini_key:
        result = await _call_gemini(client, prompt_text, gemini_key)
        if result:
            provider = "gemini"

    if not result and groq_key:
        result = await _call_groq(client, prompt_text, groq_key)
        if result:
            provider = "groq"

    if not result:
        # Si ambos proveedores fallaron pero tenemos un análisis previo razonablemente reciente, reusarlo
        if cached and (now_mono - cached[0]) < CACHE_TTL_SECONDS * 2:
            return cached[1]
        return None

    art_now = datetime.now(timezone(timedelta(hours=-3)))
    payload = {
        "summary": result[0],
        "recommendation": result[1],
        "provider": provider,
        "model": result[2],
        "generated_at": art_now.isoformat(),
    }
    _AI_CACHE[zone_id] = (now_mono, payload)
    return payload
