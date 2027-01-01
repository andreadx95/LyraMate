import os

from .base import LLMError, LLMProvider
from .openai_compat import OpenAICompatibleProvider

PROVIDERS = {
    "openai": OpenAICompatibleProvider,
}


def create_provider() -> LLMProvider:
    """Build the provider selected by LLM_PROVIDER (default: openai)."""
    name = os.getenv("LLM_PROVIDER", "openai").strip().lower()
    provider_cls = PROVIDERS.get(name)
    if provider_cls is None:
        raise ValueError(f"Unknown LLM_PROVIDER '{name}'. Available: {', '.join(PROVIDERS)}")
    return provider_cls()


__all__ = ["LLMError", "LLMProvider", "OpenAICompatibleProvider", "create_provider", "PROVIDERS"]
