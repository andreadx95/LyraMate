"""App version, read from the VERSION file at the repository root."""
from pathlib import Path

_VERSION_FILE = Path(__file__).resolve().parent.parent / "VERSION"

try:
    __version__ = _VERSION_FILE.read_text(encoding="utf-8").strip() or "unknown"
except OSError:
    __version__ = "unknown"
