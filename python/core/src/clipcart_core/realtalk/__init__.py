"""Real-model TTS and talking-head plug-ins on Modal (TEST ONLY, CLIPCART_REAL_MODELS=1).

The engines implement the V4 talking interfaces in clipcart_core.talking.api (the one source of truth) and are
registered, opt-in, in clipcart_core.talking.tts_registry (`kokoro_modal`) and animate_registry (`ditto_modal`).
REGISTRY_ENTRIES in each module is what those registries list; a test keeps them equal.
"""
