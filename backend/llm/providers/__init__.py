from .base import LLMError, LLMProvider
from .openai_compat import OpenAICompatibleProvider

PROVIDERS = {
    "openai": OpenAICompatibleProvider,
}


def create_provider(llm_settings) -> LLMProvider:
    """Build the provider described by an LLMSettings object."""
    provider_cls = PROVIDERS.get(llm_settings.provider)
    if provider_cls is None:
        raise ValueError(f"Unknown LLM provider '{llm_settings.provider}'. Available: {', '.join(PROVIDERS)}")
    return provider_cls(
        base_url=llm_settings.base_url,
        model=llm_settings.model,
        api_key=llm_settings.api_key,
    )


__all__ = ["LLMError", "LLMProvider", "OpenAICompatibleProvider", "create_provider", "PROVIDERS"]
