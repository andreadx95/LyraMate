# Changelog

All notable changes to LyraMate are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Features marked *(testing)* work but are still being evaluated.

## [Unreleased]

## [0.2.0] - 2027-01-01

### Added
- Single app version in the `VERSION` file, shown by the backend and in the settings panel.
- `scripts/bump-version.py` to set the version everywhere and open its changelog section.
- GitHub Actions build of the Windows frontend app (frontend only: the backend is installed separately).
- Generic OpenAI-compatible LLM provider: works with Ollama, llama.cpp, LM Studio, vLLM and cloud APIs, with streaming and images.
- Backend-owned settings (`backend/settings.json`) with a settings API; LLM, Whisper and voice changes apply without restarting.
- Dedicated settings window with app, language model (presets, connection test, model list), assistant and speech sections.

### Changed
- The LLM server, model and other options moved from `.env` to the settings window; `.env` now only gives the initial values.
- Ollama is used through its OpenAI-compatible endpoint; the `ollama` Python package is no longer needed.

### Security
- The API refuses browser requests from origins other than the LyraMate app, for HTTP and WebSocket.
- The settings API answers only local clients.

## [0.1.0] - 2027-01-01

### Added
- Desktop avatar: transparent, always-on-top Tauri window with a Three.js VRM model, draggable with Ctrl.
- Voice pipeline: speech-to-text with faster-whisper, replies from a local LLM through Ollama, speech with Piper TTS.
- Voice transcription endpoint and voice chat API.
- Webcam and screen sharing, so the assistant can see what you show it.
- Code display in the transcript for the scripts the assistant runs.
- Streaming voice chat over WebSocket: the reply is spoken sentence by sentence as it is generated.
- Progressive reveal of the reply text, synced to the audio chunks.
- VRMA animation pool with weighted random choice per avatar state *(testing)*.

### Fixed
- Empty transcriptions no longer send a request to the LLM.
- WebSocket TTS segmentation reworked for smoother audio.
- Piper text cleanup removes Markdown asterisks.
- Transcript height and window styles.
