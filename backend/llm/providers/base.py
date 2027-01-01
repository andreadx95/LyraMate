from typing import Any, Dict, Iterator, List


class LLMError(Exception):
    """Error raised by a provider, with a short message meant to be spoken."""

    def __init__(self, spoken: str, detail: str = ""):
        super().__init__(detail or spoken)
        self.spoken = spoken


class LLMProvider:
    """
    Base class for LLM backends.

    Messages use a neutral format:
        {"role": "system" | "user" | "assistant", "content": str, "images": [base64, ...]}
    Each provider converts them to its own protocol.
    """

    name: str = "base"
    model: str = ""
    base_url: str = ""

    def complete(self, messages: List[Dict[str, Any]]) -> str:
        raise NotImplementedError

    def stream(self, messages: List[Dict[str, Any]]) -> Iterator[str]:
        # Default: no real streaming, yield the full answer at once.
        yield self.complete(messages)

    def is_available(self) -> bool:
        raise NotImplementedError

    def list_models(self) -> List[str]:
        """Models offered by the server (empty if the server cannot list them)."""
        return []

    def close(self) -> None:
        pass

    def describe(self) -> Dict[str, str]:
        return {"provider": self.name, "model": self.model, "base_url": self.base_url}
