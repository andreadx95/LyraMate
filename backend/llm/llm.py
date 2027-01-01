import os
import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, AsyncIterator, Dict, Iterator, List, Optional

from llm.providers import LLMError, LLMProvider, create_provider

_llm_pool = ThreadPoolExecutor(max_workers=1)

GENERIC_ERROR = "Sorry, I had a problem. Can you repeat?"


class LLM:
    def __init__(self, provider: Optional[LLMProvider] = None):
        self.provider = provider or create_provider()
        self.model = self.provider.model
        self.conversation_history: List[Dict[str, Any]] = []
        # Lock: history is touched from the worker thread and from reset requests.
        self._lock = threading.Lock()

        self.available = self.provider.is_available()
        if not self.available:
            print(f"⚠️ LLM server not reachable at {self.provider.base_url} (will retry on each request)")

        prompt_path = Path(__file__).parent / "system_prompt.txt"
        self.system_prompt = prompt_path.read_text(encoding="utf-8").format(
            language=os.getenv("LLM_LANGUAGE", "English"),
            assistant_name=os.getenv("LLM_ASSISTANT_NAME", "OpenMate"),
            user_name=os.getenv("LLM_USER_NAME", "User"),
            os_context=os.getenv("LLM_OS_CONTEXT", "Unknown OS"),
        )

    def describe(self) -> Dict[str, str]:
        return self.provider.describe()

    # ---------- history ----------

    def _begin_turn(self, user_message: str, images: Optional[List[str]]) -> List[Dict[str, Any]]:
        user_entry: Dict[str, Any] = {"role": "user", "content": user_message}
        if images:
            user_entry["images"] = images
        with self._lock:
            self.conversation_history.append(user_entry)
            return [{"role": "system", "content": self.system_prompt}] + list(self.conversation_history)

    def _end_turn(self, assistant_text: str) -> None:
        with self._lock:
            self.conversation_history.append({"role": "assistant", "content": assistant_text})

    def _abort_turn(self) -> None:
        """Drop the pending user message so a failed request does not pollute the history."""
        with self._lock:
            if self.conversation_history and self.conversation_history[-1]["role"] == "user":
                self.conversation_history.pop()

    def reset_conversation(self):
        with self._lock:
            self.conversation_history = []

    # ---------- chat ----------

    def chat(self, user_message: str, images: Optional[List[str]] = None) -> Dict[str, Any]:
        """Send a message and return {'response': text}."""
        messages = self._begin_turn(user_message, images)
        try:
            text = self.provider.complete(messages)
        except LLMError as e:
            print(f"❌ LLM Error: {e}")
            self._abort_turn()
            return {"response": e.spoken}
        except Exception as e:
            print(f"❌ LLM Error: {e}")
            self._abort_turn()
            return {"response": GENERIC_ERROR}

        self.available = True
        self._end_turn(text)
        return {"response": text}

    def chat_stream(self, user_message: str, images: Optional[List[str]] = None) -> Iterator[str]:
        """Stream model output chunk by chunk while keeping the history."""
        messages = self._begin_turn(user_message, images)
        chunks: List[str] = []
        try:
            for content in self.provider.stream(messages):
                chunks.append(content)
                yield content
        except Exception as e:
            print(f"❌ LLM Stream Error: {e}")
            spoken = e.spoken if isinstance(e, LLMError) else GENERIC_ERROR
            if chunks:
                # Keep what was already said, then report the problem.
                self._end_turn("".join(chunks))
            else:
                self._abort_turn()
            yield (" " if chunks else "") + spoken
            return

        self.available = True
        self._end_turn("".join(chunks))

    async def chat_async(self, user_message: str, images: Optional[List[str]] = None) -> Dict[str, Any]:
        """Async chat(): does not block the FastAPI event loop."""
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(_llm_pool, self.chat, user_message, images)

    async def chat_stream_async(self, user_message: str, images: Optional[List[str]] = None) -> AsyncIterator[str]:
        """Async chat_stream(): the HTTP stream is read in a worker thread."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        done = object()

        def worker():
            try:
                for chunk in self.chat_stream(user_message, images):
                    loop.call_soon_threadsafe(queue.put_nowait, chunk)
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, done)

        future = loop.run_in_executor(_llm_pool, worker)
        while True:
            item = await queue.get()
            if item is done:
                break
            yield item
        await future


# Test (from backend/): python -m llm.llm
if __name__ == "__main__":
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")

    llm = LLM()
    print(f"=== Test {llm.describe()} ===\n")
    print("AI: ", end="", flush=True)
    for part in llm.chat_stream("What's your name?"):
        print(part, end="", flush=True)
    print()
