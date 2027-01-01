import base64
import json
import os
from typing import Any, Dict, Iterator, List, Optional

import httpx

from .base import LLMError, LLMProvider

DEFAULT_BASE_URL = "http://localhost:11434/v1"
DEFAULT_MODEL = "gemma3:12b"

# Short connect timeout, long read timeout: local models can take
# tens of seconds before the first token (model load, long prompt).
_TIMEOUT = httpx.Timeout(connect=5.0, read=300.0, write=30.0, pool=5.0)


def _default_base_url() -> str:
    base_url = os.getenv("LLM_BASE_URL")
    if base_url:
        return base_url
    # Fallback for old .env files that only set OLLAMA_HOST.
    ollama_host = os.getenv("OLLAMA_HOST")
    if ollama_host:
        return ollama_host.rstrip("/") + "/v1"
    return DEFAULT_BASE_URL


def _guess_mime(image_b64: str) -> str:
    try:
        head = base64.b64decode(image_b64[:32], validate=False)
    except Exception:
        return "image/png"
    if head.startswith(b"\x89PNG"):
        return "image/png"
    if head.startswith(b"\xff\xd8"):
        return "image/jpeg"
    if head.startswith(b"GIF8"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


class OpenAICompatibleProvider(LLMProvider):
    """
    Any server exposing the OpenAI Chat Completions API:
    Ollama (/v1), llama.cpp server, LM Studio, vLLM, OpenRouter, OpenAI...
    """

    name = "openai"

    def __init__(
        self,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        api_key: Optional[str] = None,
    ):
        self.base_url = (base_url or _default_base_url()).rstrip("/")
        self.model = model or os.getenv("LLM_MODEL") or os.getenv("OLLAMA_MODEL") or DEFAULT_MODEL
        self.api_key = api_key if api_key is not None else os.getenv("LLM_API_KEY", "")

        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        self._client = httpx.Client(base_url=self.base_url, headers=headers, timeout=_TIMEOUT)

    # ---------- message conversion ----------

    @staticmethod
    def _convert(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        converted = []
        for msg in messages:
            images = msg.get("images") or []
            if not images:
                converted.append({"role": msg["role"], "content": msg.get("content", "")})
                continue
            parts: List[Dict[str, Any]] = [{"type": "text", "text": msg.get("content", "")}]
            for img in images:
                parts.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{_guess_mime(img)};base64,{img}"},
                    }
                )
            converted.append({"role": msg["role"], "content": parts})
        return converted

    def _payload(self, messages: List[Dict[str, Any]], stream: bool) -> Dict[str, Any]:
        return {"model": self.model, "messages": self._convert(messages), "stream": stream}

    # ---------- error mapping ----------

    def _raise_for_status(self, response: httpx.Response) -> None:
        if response.status_code < 400:
            return
        try:
            body = response.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            body = ""
        detail = f"HTTP {response.status_code} from {self.base_url}: {body}"
        if response.status_code in (401, 403):
            raise LLMError("The model server rejected the API key.", detail)
        if response.status_code == 404:
            raise LLMError(f"The model {self.model} was not found on the server.", detail)
        raise LLMError("The model server returned an error. Can you repeat?", detail)

    def _wrap_network_error(self, exc: Exception) -> LLMError:
        if isinstance(exc, httpx.ConnectError):
            return LLMError("I cannot reach the model server. Is it running?", str(exc))
        if isinstance(exc, httpx.TimeoutException):
            return LLMError("The model is taking too long to answer.", str(exc))
        return LLMError("Sorry, I had a problem. Can you repeat?", str(exc))

    # ---------- API ----------

    def complete(self, messages: List[Dict[str, Any]]) -> str:
        try:
            response = self._client.post("/chat/completions", json=self._payload(messages, stream=False))
        except httpx.HTTPError as exc:
            raise self._wrap_network_error(exc) from exc
        self._raise_for_status(response)
        data = response.json()
        try:
            return data["choices"][0]["message"].get("content") or ""
        except (KeyError, IndexError, TypeError) as exc:
            raise LLMError("Sorry, I had a problem. Can you repeat?", f"Unexpected response: {data}") from exc

    def stream(self, messages: List[Dict[str, Any]]) -> Iterator[str]:
        try:
            with self._client.stream(
                "POST", "/chat/completions", json=self._payload(messages, stream=True)
            ) as response:
                self._raise_for_status(response)
                for line in response.iter_lines():
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    data = line[len("data:"):].strip()
                    if data == "[DONE]":
                        break
                    try:
                        event = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    if event.get("error"):
                        raise LLMError("The model server returned an error. Can you repeat?", str(event["error"]))
                    choices = event.get("choices") or []
                    if not choices:
                        continue
                    content = (choices[0].get("delta") or {}).get("content")
                    if content:
                        yield content
        except httpx.HTTPError as exc:
            raise self._wrap_network_error(exc) from exc

    def is_available(self) -> bool:
        try:
            response = self._client.get("/models", timeout=2.0)
            return response.status_code < 400
        except httpx.HTTPError:
            return False
