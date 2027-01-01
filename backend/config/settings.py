"""
Backend settings.

backend/settings.json is the single source of truth for everything the user
can change at runtime (LLM, speech-to-text, text-to-speech).
backend/.env only keeps what is needed to boot (API_HOST, API_PORT, CORS)
and is used once to create settings.json when it does not exist yet.
"""
import json
import os
import threading
from pathlib import Path
from typing import Any, Dict, List, Literal, Tuple

from pydantic import BaseModel, ConfigDict, Field, field_validator

BASE_DIR = Path(__file__).resolve().parent.parent
SETTINGS_FILE = BASE_DIR / "settings.json"
PIPER_DIR = BASE_DIR / "models" / "piper"

WHISPER_MODELS = [
    "tiny", "base", "small", "medium", "large-v3", "large-v3-turbo",
    "tiny.en", "base.en", "small.en", "medium.en", "distil-large-v3",
]
WHISPER_DEVICES = ["cuda", "cpu", "auto"]
LLM_PRESETS = [
    {"label": "Ollama", "base_url": "http://localhost:11434/v1"},
    {"label": "llama.cpp", "base_url": "http://localhost:8080/v1"},
    {"label": "LM Studio", "base_url": "http://localhost:1234/v1"},
    {"label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1"},
]


class _Section(BaseModel):
    model_config = ConfigDict(extra="ignore", validate_assignment=True)


class LLMSettings(_Section):
    provider: Literal["openai"] = "openai"
    base_url: str = "http://localhost:11434/v1"
    model: str = "gemma3:12b"
    api_key: str = ""
    language: str = "English"
    user_name: str = "User"
    assistant_name: str = "Lyra"
    os_context: str = "Windows"

    @field_validator("base_url")
    @classmethod
    def _check_url(cls, v: str) -> str:
        v = v.strip().rstrip("/")
        if not v.startswith(("http://", "https://")):
            raise ValueError("base_url must start with http:// or https://")
        return v

    @field_validator("model")
    @classmethod
    def _check_model(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("model cannot be empty")
        return v


class STTSettings(_Section):
    model: str = "medium"
    device: Literal["cuda", "cpu", "auto"] = "cuda"
    language: str = "en"
    beam_size: int = Field(default=5, ge=1, le=10)
    vad_filter: bool = True


class TTSSettings(_Section):
    voice: str = "en_US-amy-medium"


class Settings(_Section):
    llm: LLMSettings = Field(default_factory=LLMSettings)
    stt: STTSettings = Field(default_factory=STTSettings)
    tts: TTSSettings = Field(default_factory=TTSSettings)

    def public(self) -> Dict[str, Any]:
        """Settings safe to send to a client: the API key is never returned."""
        data = self.model_dump()
        data["llm"]["api_key_set"] = bool(data["llm"].pop("api_key"))
        return data


def _env(name: str, default: str = "") -> str:
    value = os.getenv(name)
    # python-dotenv keeps "value # comment" only when quoted; strip just in case.
    return value.split(" #")[0].strip() if value else default


def settings_from_env() -> Settings:
    """First-run migration: build settings from the old .env variables."""
    base_url = _env("LLM_BASE_URL")
    if not base_url and _env("OLLAMA_HOST"):
        base_url = _env("OLLAMA_HOST").rstrip("/") + "/v1"

    llm = {
        "provider": _env("LLM_PROVIDER", "openai"),
        "base_url": base_url or LLMSettings().base_url,
        "model": _env("LLM_MODEL") or _env("OLLAMA_MODEL") or LLMSettings().model,
        "api_key": _env("LLM_API_KEY"),
        "language": _env("LLM_LANGUAGE", "English"),
        "user_name": _env("LLM_USER_NAME", "User"),
        "assistant_name": _env("LLM_ASSISTANT_NAME", "Lyra"),
        "os_context": _env("LLM_OS_CONTEXT", "Windows"),
    }
    stt = {
        "model": _env("WHISPER_MODEL", "medium"),
        "device": _env("WHISPER_DEVICE", "cuda"),
        "language": _env("WHISPER_LANGUAGE", "en"),
        "beam_size": int(_env("WHISPER_BEAM_SIZE", "5") or 5),
        "vad_filter": _env("WHISPER_VAD_FILTER", "True").lower() in ("1", "true", "yes"),
    }
    tts = {"voice": _env("PIPER_MODEL", "en_US-amy-medium")}
    return Settings(llm=llm, stt=stt, tts=tts)


def available_piper_voices() -> List[str]:
    if not PIPER_DIR.exists():
        return []
    return sorted(p.name[: -len(".onnx")] for p in PIPER_DIR.glob("*.onnx"))


def _deep_merge(base: Dict[str, Any], patch: Dict[str, Any]) -> Dict[str, Any]:
    merged = dict(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


class SettingsStore:
    """Thread-safe holder of the current settings, persisted to settings.json."""

    def __init__(self, path: Path = SETTINGS_FILE):
        self.path = path
        self._lock = threading.Lock()
        self._settings = self._load()

    def _load(self) -> Settings:
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                return Settings.model_validate(data)
            except Exception as e:
                print(f"⚠️ Invalid {self.path.name} ({e}); using .env values instead")
                return settings_from_env()
        settings = settings_from_env()
        self._write(settings)
        print(f"📝 Created {self.path.name} from .env")
        return settings

    def _write(self, settings: Settings) -> None:
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(settings.model_dump(), indent=2), encoding="utf-8")
        os.replace(tmp, self.path)

    @property
    def current(self) -> Settings:
        with self._lock:
            return self._settings.model_copy(deep=True)

    def preview(self, patch: Dict[str, Any]) -> Tuple[Settings, Dict[str, List[str]]]:
        """
        Validate a partial update without saving it.
        Returns the new settings and, per section, the names of the fields that change.
        """
        patch = {k: v for k, v in patch.items() if k in Settings.model_fields and isinstance(v, dict)}
        # api_key: missing or null means "keep the saved one".
        if "llm" in patch and patch["llm"].get("api_key") is None:
            patch["llm"].pop("api_key", None)

        with self._lock:
            old = self._settings
        new = Settings.model_validate(_deep_merge(old.model_dump(), patch))

        changed: Dict[str, List[str]] = {}
        for section in Settings.model_fields:
            old_s, new_s = getattr(old, section).model_dump(), getattr(new, section).model_dump()
            fields = [k for k in new_s if new_s[k] != old_s.get(k)]
            if fields:
                changed[section] = fields
        return new, changed

    def commit(self, settings: Settings) -> None:
        with self._lock:
            self._write(settings)
            self._settings = settings
