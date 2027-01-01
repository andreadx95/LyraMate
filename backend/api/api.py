from fastapi import FastAPI, UploadFile, File, Form, WebSocket, WebSocketDisconnect, Depends, Body
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel, ValidationError
import uvicorn
from pathlib import Path
import asyncio
import os
import sys
import base64
import re
from typing import Any, Dict, Optional
import uuid
from dotenv import load_dotenv

# FIX: Add parent directory to path
sys.path.insert(0, str(Path(__file__).parent.parent))

from speech.stt import SpeechToText
from llm.llm import LLM
from llm.providers import PROVIDERS, LLMError, create_provider
from speech.tts import TextToSpeech
from utils.executor import run_ai_code, run_ai_code_async, extract_code
from config.settings import (
    LLM_PRESETS,
    WHISPER_DEVICES,
    WHISPER_MODELS,
    SettingsStore,
    available_piper_voices,
)
from api.security import OriginGuard, allowed_origins, require_local
from version import __version__

# Base directory (backend/)
BASE_DIR = Path(__file__).resolve().parent.parent
ENV_FILE = BASE_DIR / ".env"

# Load environment variables from backend/.env regardless of cwd
load_dotenv(dotenv_path=ENV_FILE)

TEMP_AUDIO_DIR = BASE_DIR / "temp_audio"

# Initialize FastAPI
app = FastAPI(title="LyraMate API", version=__version__)

# Only the LyraMate app may call the API from a browser context.
_origins = allowed_origins()
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(OriginGuard, origins=_origins)

# Initialize components
settings_store: Optional[SettingsStore] = None
stt = None
llm = None
tts = None
_settings_lock = asyncio.Lock()


def _load_stt(stt_settings):
    print(f"📝 Loading Whisper: {stt_settings.model} on {stt_settings.device}")
    return SpeechToText.from_settings(stt_settings)


def _load_llm(llm_settings):
    instance = LLM(llm_settings)
    info = instance.describe()
    print(f"   Provider: {info['provider']} | Model: {info['model']} | URL: {info['base_url']}")
    return instance


def _load_tts(tts_settings):
    print(f"🎙️ Loading Piper TTS: {tts_settings.voice}")
    return TextToSpeech(voice=tts_settings.voice)


@app.on_event("startup")
async def startup_event():
    """Initialize components on startup"""
    global settings_store, stt, llm, tts

    print("🚀 Initializing LyraMate...")
    settings_store = SettingsStore()
    settings = settings_store.current

    # STT
    try:
        stt = _load_stt(settings.stt)
    except Exception as e:
        print(f"❌ STT unavailable: {e}")
        print("   Speech recognition will be disabled.")
        stt = None

    # LLM
    try:
        print("🧠 Loading LLM...")
        llm = _load_llm(settings.llm)
    except Exception as e:
        print(f"❌ LLM unavailable: {e}")
        print("   Check the LLM settings (settings.json or the Settings panel).")
        llm = None

    # TTS
    try:
        tts = _load_tts(settings.tts)
    except Exception as e:
        print(f"❌ TTS unavailable: {e}")
        print("   Text-to-speech will be disabled.")
        tts = None

    components_ok = sum(1 for c in [stt, llm, tts] if c is not None)
    print(f"\n{'✅' if components_ok == 3 else '⚠️'} LyraMate started ({components_ok}/3 components active)")

# Pydantic models
class ChatRequest(BaseModel):
    message: str

class ChatResponse(BaseModel):
    response: str
    audio_file: str = None


def _drain_tts_segments(buffer: str):
    """Return complete sentence-like segments and remainder."""
    first_chunk_target = int(os.getenv("STREAM_TTS_FIRST_CHUNK_CHARS", "70"))
    next_chunk_target = int(os.getenv("STREAM_TTS_CHUNK_CHARS", "120"))

    # Prefer early splits on strong punctuation and line breaks.
    parts = re.split(r"(?<=[.!?])\s+|\n+", buffer)
    if len(parts) <= 1:
        # If no strong punctuation yet, allow earlier chunking by softer separators.
        if len(buffer) >= first_chunk_target:
            soft_split = max(
                buffer.rfind(",", 0, first_chunk_target),
                buffer.rfind(";", 0, first_chunk_target),
                buffer.rfind(":", 0, first_chunk_target),
            )
            if soft_split > 20:
                return [buffer[: soft_split + 1].strip()], buffer[soft_split + 1 :]

        # Fallback: split by nearest whitespace around target lengths.
        if len(buffer) >= first_chunk_target and " " in buffer:
            split_target = first_chunk_target
            split_at = buffer.rfind(" ", 0, split_target)
            if split_at < 20 and len(buffer) >= next_chunk_target:
                split_target = next_chunk_target
                split_at = buffer.rfind(" ", 0, split_target)
            if split_at > 20:
                return [buffer[:split_at].strip()], buffer[split_at + 1 :]
        return [], buffer
    return [p.strip() for p in parts[:-1] if p.strip()], parts[-1]

# === ENDPOINTS ===

@app.get("/")
async def root():
    """Health check"""
    return {
        "status": "online",
        "message": "LyraMate API is running",
        "version": __version__,
        "components": {
            "stt": stt is not None,
            "llm": llm is not None,
            "tts": tts is not None
        },
        "llm": llm.describe() if llm is not None else None,
    }

@app.post("/voice-transcribe")
async def voice_transcribe(audio: UploadFile = File(...)):
    """
    Voice transcription endpoint
    Input: audio file
    Output: transcription (text)
    """
    if stt is None:
        return {"error": "STT unavailable. Whisper was not loaded.", "transcription": None}

    # Read audio into memory
    audio_bytes = await audio.read()

    # Save to temp file for Whisper (use safe random name, never client-supplied filename)
    temp_audio = TEMP_AUDIO_DIR / f"{uuid.uuid4().hex}.wav"
    temp_audio.parent.mkdir(exist_ok=True)
    with open(temp_audio, "wb") as f:
        f.write(audio_bytes)

    # STT: audio -> text
    try:
        transcription = await stt.transcribe_file_async(temp_audio)
    except Exception as e:
        print(f"❌ STT Error: {e}")
        temp_audio.unlink(missing_ok=True)
        return {"error": f"Audio transcription error: {e}", "transcription": None}

    temp_audio.unlink(missing_ok=True)
    return {"transcription": transcription}

@app.post("/voice-chat")
async def voice_chat(
    text: Optional[str] = Form(None),
    image: Optional[UploadFile] = File(None),
):
    """
    Voice chat endpoint (with optional vision)
    Input: text + optional image
    Output: text response + audio
    """
    if llm is None:
        return {"error": "LLM unavailable. Check the LLM settings.", "transcription": None, "response": None, "audio_file": None}

    # If image provided, encode to base64
    image_b64 = None
    if image is not None:
        image_bytes = await image.read()
        image_b64 = base64.b64encode(image_bytes).decode("utf-8")

    user_message = text or ""
    
    print(f"👤 User{' (vision+voice)' if image_b64 else ''}: {user_message}")

    extracted_code = None
    # Check if user requests reset
    if "reset" in user_message.lower():
        llm.reset_conversation()
        response_text = "Conversation reset!"
    else:
        # LLM: generate response, with image if available
        kwargs = {}
        if image_b64:
            kwargs["images"] = [image_b64]
        llm_response = await llm.chat_async(user_message, **kwargs)
        response_text = llm_response["response"]
        print(f"🤖 RAW AI: {response_text}")
        extracted_code = extract_code(response_text)
        if isinstance(extracted_code, list) and extracted_code:
            stdout, stderr = await run_ai_code_async(extracted_code[0])
            message_result = stdout.replace("\n", "") if stdout else ""
            message_result += f" (Error: {stderr.strip()})" if stderr else ""
            response_text = f"Ok {message_result}"


    # TTS: text -> audio
    audio_output = TEMP_AUDIO_DIR / f"response_{hash(response_text)}.wav"
    try:
        await tts.synthesize_async(response_text, output_file=str(audio_output))
    except Exception as e:
        print(f"TTS Error: {e}")
        audio_output = None

    return {
        "transcription": user_message,
        "response": response_text,
        "code": extracted_code[0] if isinstance(extracted_code, list) and extracted_code else None,
        "audio_file": f"/audio/{audio_output.name}" if audio_output else None
    }

@app.get("/audio/{filename}")
async def get_audio(filename: str):
    """Serve generated audio files"""
    file_path = (TEMP_AUDIO_DIR / filename).resolve()
    if not str(file_path).startswith(str(TEMP_AUDIO_DIR.resolve())):
        return {"error": "Invalid filename"}
    if file_path.exists():
        # Delete temp response audio once the response is sent.
        return FileResponse(
            file_path,
            media_type="audio/wav",
            background=BackgroundTask(lambda: file_path.unlink(missing_ok=True)),
        )
    return {"error": "File not found"}

@app.post("/reset")
async def reset_conversation():
    """Reset conversation"""
    if llm is None:
        return {"error": "LLM unavailable"}
    llm.reset_conversation()
    return {"message": "Conversation reset"}


# === SETTINGS ===

def _status() -> Dict[str, bool]:
    return {"stt": stt is not None, "llm": llm is not None, "tts": tts is not None}


def _validation_message(e: ValidationError) -> str:
    return "; ".join(
        f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in e.errors()
    )


def _settings_payload(extra: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = {
        "settings": settings_store.current.public(),
        "status": _status(),
        "options": {
            "llm_providers": list(PROVIDERS),
            "llm_presets": LLM_PRESETS,
            "whisper_models": WHISPER_MODELS,
            "whisper_devices": WHISPER_DEVICES,
            "piper_voices": available_piper_voices(),
        },
    }
    if extra:
        payload.update(extra)
    return payload


@app.get("/settings", dependencies=[Depends(require_local)])
async def get_settings():
    """Current backend settings (the API key is never returned) and the allowed values."""
    return _settings_payload()


@app.patch("/settings", dependencies=[Depends(require_local)])
async def update_settings(patch: Dict[str, Any] = Body(...)):
    """
    Partial update, e.g. {"llm": {"model": "qwen3:8b"}}.
    Only the components whose settings changed are reloaded; if a reload fails
    nothing is saved and the old component keeps running.
    """
    global stt, llm, tts
    loop = asyncio.get_running_loop()

    async with _settings_lock:
        try:
            new, changed = settings_store.preview(patch)
        except ValidationError as e:
            return JSONResponse(status_code=400, content={"detail": _validation_message(e)})

        if not changed:
            return _settings_payload({"changed": {}, "reloaded": []})

        # 1. Prepare the new components (may fail: nothing applied yet).
        new_stt = new_tts = None
        stt_fields = set(changed.get("stt", []))
        if "tts" in changed:
            if new.tts.voice not in available_piper_voices():
                return JSONResponse(
                    status_code=400,
                    content={"detail": f"Piper voice '{new.tts.voice}' not found in models/piper."},
                )
            try:
                new_tts = await loop.run_in_executor(None, _load_tts, new.tts)
            except Exception as e:
                return JSONResponse(status_code=400, content={"detail": f"Cannot load the voice: {e}"})

        if stt_fields & {"model", "device"} or (stt_fields and stt is None):
            try:
                new_stt = await loop.run_in_executor(None, _load_stt, new.stt)
            except Exception as e:
                return JSONResponse(status_code=400, content={"detail": f"Cannot load Whisper: {e}"})

        # 2. Save, then swap the components in.
        settings_store.commit(new)
        reloaded = []

        if new_stt is not None:
            stt = new_stt
            reloaded.append("stt")
        elif stt_fields and stt is not None:
            stt.configure(language=new.stt.language, beam_size=new.stt.beam_size, vad_filter=new.stt.vad_filter)
            reloaded.append("stt")

        if new_tts is not None:
            tts = new_tts
            reloaded.append("tts")

        if "llm" in changed:
            try:
                if llm is None:
                    llm = await loop.run_in_executor(None, _load_llm, new.llm)
                else:
                    await loop.run_in_executor(None, llm.configure, new.llm)
                reloaded.append("llm")
            except Exception as e:
                print(f"❌ LLM reconfigure error: {e}")

        print(f"⚙️ Settings updated: {changed} (reloaded: {reloaded})")
        return _settings_payload({"changed": changed, "reloaded": reloaded})


class LLMProbeRequest(BaseModel):
    provider: Optional[str] = None
    base_url: Optional[str] = None
    api_key: Optional[str] = None  # None = use the saved key


@app.post("/settings/llm/models", dependencies=[Depends(require_local)])
async def probe_llm_server(req: LLMProbeRequest):
    """
    Check an LLM server (saved or not yet saved) and list its models.
    Used by the Settings panel for "Test connection" and the model list.
    """
    current = settings_store.current.llm
    overrides = {k: v for k, v in req.model_dump().items() if v is not None}
    try:
        candidate = current.model_copy(update=overrides)
        candidate = type(current).model_validate(candidate.model_dump())
        provider = create_provider(candidate)
    except (ValidationError, ValueError) as e:
        message = _validation_message(e) if isinstance(e, ValidationError) else str(e)
        return {"available": False, "models": [], "error": message}

    loop = asyncio.get_running_loop()
    try:
        models = await loop.run_in_executor(None, provider.list_models)
        return {"available": True, "models": models, "error": None}
    except LLMError as e:
        return {"available": False, "models": [], "error": e.spoken}
    except Exception as e:
        return {"available": False, "models": [], "error": str(e)}
    finally:
        provider.close()


# WebSocket for real-time streaming (test)
@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    
    if llm is None:
        await websocket.send_json({"error": "LLM unavailable. Check the LLM settings."})
        await websocket.close()
        return
    
    try:
        while True:
            data = await websocket.receive_text()
            
            # Check if user requests reset
            if "reset" in data.lower():
                llm.reset_conversation()
                await websocket.send_json({
                    "response": "Conversation reset!"
                })
            else:
                # Process message
                llm_response = await llm.chat_async(data)
                
                await websocket.send_json({
                    "response": llm_response["response"]
                })
    except WebSocketDisconnect:
        print("Client disconnected")


@app.websocket("/ws/voice-stream")
async def websocket_voice_stream(websocket: WebSocket):
    """Stream LLM text and TTS audio chunks with low latency."""
    await websocket.accept()

    if llm is None:
        await websocket.send_json({"type": "error", "error": "LLM unavailable. Check the LLM settings."})
        await websocket.close()
        return

    if tts is None:
        await websocket.send_json({"type": "error", "error": "TTS unavailable. Piper could not be loaded."})
        await websocket.close()
        return

    try:
        while True:
            payload = await websocket.receive_json()
            user_message = payload.get("text", "") or ""
            image_b64 = payload.get("image")

            if "reset" in user_message.lower():
                llm.reset_conversation()
                await websocket.send_json({"type": "done", "response": "Conversation reset!", "code": None})
                continue

            stream_kwargs = {}
            if image_b64:
                stream_kwargs["images"] = [image_b64]

            full_response_parts = []
            tts_pending = ""
            sequence = 0

            async for chunk in llm.chat_stream_async(user_message, **stream_kwargs):
                full_response_parts.append(chunk)
                await websocket.send_json({"type": "text_chunk", "chunk": chunk})

                tts_pending += chunk
                ready_segments, tts_pending = _drain_tts_segments(tts_pending)
                for segment in ready_segments:
                    if not segment:
                        continue
                    try:
                        audio_bytes = await tts.synthesize_bytes_async(segment)
                        await websocket.send_json(
                            {
                                "type": "audio_chunk",
                                "seq": sequence,
                                "text": segment,
                                "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                            }
                        )
                        sequence += 1
                    except Exception as e:
                        print(f"TTS Stream Error: {e}")

            if tts_pending.strip():
                try:
                    audio_bytes = await tts.synthesize_bytes_async(tts_pending.strip())
                    await websocket.send_json(
                        {
                            "type": "audio_chunk",
                            "seq": sequence,
                            "text": tts_pending.strip(),
                            "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                        }
                    )
                except Exception as e:
                    print(f"TTS Stream Tail Error: {e}")

            response_text = "".join(full_response_parts)
            extracted_code = extract_code(response_text)

            if isinstance(extracted_code, list) and extracted_code:
                stdout, stderr = await run_ai_code_async(extracted_code[0])
                message_result = stdout.replace("\n", "") if stdout else ""
                message_result += f" (Error: {stderr.strip()})" if stderr else ""
                execution_text = f"Ok {message_result}".strip()

                await websocket.send_json({"type": "text_chunk", "chunk": execution_text})

                execution_segments, _ = _drain_tts_segments(execution_text)
                if not execution_segments:
                    execution_segments = [execution_text]

                for segment in execution_segments:
                    try:
                        audio_bytes = await tts.synthesize_bytes_async(segment)
                        await websocket.send_json(
                            {
                                "type": "audio_chunk",
                                "seq": sequence,
                                "text": segment,
                                "audio_b64": base64.b64encode(audio_bytes).decode("ascii"),
                            }
                        )
                        sequence += 1
                    except Exception as e:
                        print(f"TTS Execution Chunk Error: {e}")

                response_text = execution_text

            await websocket.send_json(
                {
                    "type": "done",
                    "response": response_text,
                    "code": extracted_code[0] if isinstance(extracted_code, list) and extracted_code else None,
                }
            )
    except WebSocketDisconnect:
        print("Voice stream client disconnected")
    except Exception as e:
        print(f"Voice stream websocket error: {e}")

# Run server
if __name__ == "__main__":
    uvicorn.run(
        "api.api:app",
        host=os.getenv("API_HOST", "127.0.0.1"),
        port=int(os.getenv("API_PORT", 8000)),
        reload=True
    )