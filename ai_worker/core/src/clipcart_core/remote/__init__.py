"""Real-model plug-ins that run on Modal cloud GPUs (TEST ONLY, opt-in with CLIPCART_REAL_MODELS=1).

`calls.py` holds the shared call loop (deadline, stop, progress, error mapping) and the opt-in guard.
`modal_backend.py` is the only module that imports `modal`, lazily. Nothing here imports torch.
The Modal app itself lives in ai_worker/real_models/rm_app.py.
"""
