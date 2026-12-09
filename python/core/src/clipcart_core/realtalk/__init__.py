"""Real-model TTS and talking-head plug-ins on Modal (TEST ONLY, CLIPCART_REAL_MODELS=1).

`interface.py` mirrors the names in the V4 plan (clipcart_core.talking.api on the avatar-v4 branch:
Voice, TtsSettings, AudioFile, TtsEngine.speak, TalkingSettings, TalkingEngine.animate_talking, NoSpeech,
ScriptTooLong, VoiceUnavailable). V4's code lives on another branch, so this package keeps its own copy;
when V4 merges, interface.py becomes a re-export of clipcart_core.talking.api and the engines move into
V4's tts_registry / animate_registry (see REGISTRY_ENTRIES in each engine module).
"""
