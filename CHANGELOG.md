# Changelog

All notable changes to LyraMate are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Features marked *(testing)* work but are still being evaluated.

## [Unreleased]

### Added
- Single app version in the `VERSION` file, shown by the backend and in the settings panel.
- `scripts/bump-version.py` to set the version everywhere and open its changelog section.
- GitHub Actions build of the Windows frontend app (frontend only: the backend is installed separately).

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
