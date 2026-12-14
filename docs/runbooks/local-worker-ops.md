# Runbook: the laptop GPU worker in the background

Everything here runs in Windows PowerShell from `ai_worker\local_gpu\` of the checkout you want the worker to run from.
No admin rights are needed. None of these scripts reads `.env.local`; the worker reads it itself
(`CLIPCART_ENV_FILE`, else `<repo root>\.env.local`).

## 0. Before you start

1. Stop any worker you started by hand (`start-worker.ps1` window: Ctrl-C once, wait for "worker_stopped").
   Two workers on one 6 GB GPU will run out of memory. (An old worker does not take the GPU lock, so the new one
   cannot tell it is there.)
2. The venv must exist (README "Setup"). If you use a venv other than `%LOCALAPPDATA%\clipcart\venv-gpu`, pass it
   below with `-VenvPath`.
3. The `worker_heartbeats` migration should be applied (`pnpm --filter web db:migrate`). Without it the worker still
   runs; the badge just says "offline" and the sweeper uses only its 90-minute rule for stuck jobs.

## 1. Install auto-start

```powershell
.\service\install-worker-task.ps1 -DryRun     # shows exactly what would be registered
.\service\install-worker-task.ps1 -StartNow   # registers "ClipCart GPU Worker" and starts it now
# other venv / env file:
.\service\install-worker-task.ps1 -VenvPath "$env:LOCALAPPDATA\clipcart\venv-gpu-run" -EnvFile "C:\path\.env.local" -StartNow
```

The task starts 60 s after you log on, only while you are logged on, at below-normal priority, and not on battery
(add `-AllowOnBattery` to change that). Running the installer again updates the task in place.

## 2. Day to day

```powershell
.\service\worker-control.ps1 status   # task state, paused or not, last supervisor lines
.\service\worker-control.ps1 logs     # follow the newest worker log
.\service\worker-control.ps1 pause    # finish the current job, then stop and free the GPU (games, bench)
.\service\worker-control.ps1 resume   # start again within ~30 s
```

Logs: `%LOCALAPPDATA%\clipcart\logs\supervisor.log` and `worker-<time>.out.log` / `.err.log` (the worker's JSON
lines are in `.err.log`); files older than 14 days are deleted.

The app shows a badge: "GPU worker online / busy / Starting up / Paused / offline". "Paused" with the bench running
means the worker is waiting for the shared GPU lock; it continues by itself when the bench ends.

## 3. Remove auto-start

```powershell
.\service\uninstall-worker-task.ps1          # lets the current job finish (waits up to 15 min), then removes the task
.\service\uninstall-worker-task.ps1 -Force   # do not wait
```

## 4. The sweeper by hand

The worker already sweeps by itself (at startup, every 10 min while idle, and the deleted-users file pass once a day).
By hand, everything is a dry run until you add `--apply`:

```powershell
.\sweep.ps1                           # what would change (all steps), changes nothing
.\sweep.ps1 jobs --apply              # reset stuck jobs, fail overdue ones
.\sweep.ps1 uploads --apply           # remove photo uploads that never finished (older than a day)
.\sweep.ps1 orphans                   # list stored files whose rows or users are gone
.\sweep.ps1 orphans --apply --delete  # delete them (at most 500; --max-delete N)
```

Exit codes: 0 ok, 2 the orphan breaker tripped (nothing deleted: the user table is empty or more than half of the
files look dead; check `DATABASE_URL` and `S3_BUCKET` belong together, then `--force` if it is really right), 3
config error, 6 a step failed (see the `sweep` log line).

## 5. Troubleshooting

| What you see | Why | What to do |
|---|---|---|
| `supervisor.log`: "config error or tables missing; waiting 10 min" | env file not found or migrations not applied | check `CLIPCART_ENV_FILE` / run the migrations |
| "no CUDA GPU; waiting 60 s" | driver or wrong venv | run `start-worker.ps1` by hand to see the error |
| "crash backoff" repeating | the worker crashes at start | read the newest `worker-*.err.log` |
| badge "Paused" for a long time | the bench (or something else) holds the GPU lock | let it finish, or stop it |
| badge "offline" but the task runs | the worker is still loading models, or the heartbeat table is missing | wait a minute; apply the migration |
| "another supervisor is already running" | the task started twice | nothing: the second one exits by itself |

## 6. Videos (V2)

Videos are switched on in the web app by `VIDEO_ENABLED=true` (unset = off: POST /api/v1/videos answers 503
`VIDEO_DISABLED`, the app hides the Animate buttons and the Animate page says "Videos are turned off"; existing videos
stay readable, cancellable and deletable). Put it in the env file the web app reads (or the Vercel env). The worker needs no flag: its default
types are `generate,analyze_photos,generate_video`.

- **ffmpeg** must be on PATH (or set `CLIPCART_FFMPEG` / `CLIPCART_FFPROBE`), with libx264 and zoompan
  (`winget install Gyan.FFmpeg`). Without it the default worker logs `video_disabled` once and keeps making images;
  queued videos then fail after 30 minutes with "No video worker picked this up" (not counted against the limit).
- **A video-only worker** beside the GPU worker or the bench (the placeholder needs no GPU and no GPU lock):

  ```powershell
  uv run --frozen --no-sync clipcart-local-worker --types generate_video
  ```

  With an explicit `--types generate_video`, a missing ffmpeg is exit 3 (config error).
- **Engine:** `CLIPCART_VIDEO_ENGINE=kenburns` (the default) or `--video-engine NAME`. Leftover temp folders from a
  crash mid-encode (`%LOCALAPPDATA%\clipcart\video-tmp\*`) older than a day are removed at startup.
- **Rollout:** a worker started from a checkout without V2 code never claims `generate_video`; update the checkout the
  auto-start task runs from (`-VenvPath`), or videos time out after 30 minutes.
- **Egress:** a clip is about 0.2-3 MB; grids load only the 256 px poster. Add videos to the weekly egress check.

## 7. Video controls (V3): update the worker first

V3 adds camera presets, intensity and an end frame (design §14.1). There is **no on/off switch**: the V3 options are live
as soon as V3 web code serves the shared database. So, in this order:

1. **Update the worker** checkout the auto-start task runs from (the `-VenvPath` venv's editable install) to V3 code and
   restart it (`.\service\worker-control.ps1 pause`, update, `resume`). A V3 worker renders V2 videos exactly as before
   (the engine label becomes `kenburns@2`).
2. Check its heartbeat publishes the capabilities (`info.videoEngine.engine = "kenburns@2"`, 18 cameras, `endFrame:
   true`):
   ```sql
   select worker_id, state, info->'videoEngine' from worker_heartbeats where 'generate_video' = any(job_types) order by last_seen_at desc limit 5;
   ```
   Signed in, `GET /api/v1/videos/capabilities` shows what the app offers (`source: "worker"`).
3. **Then** merge / deploy the V3 web app.

Rules after that:
- Never start a pre-V3 worker (an old checkout, a V2 or V4 worktree cut before V3) against that database. While one is
  online the app falls back to the five V2 motions (its heartbeat has no `videoEngine`); but a V3 video queued while NO
  video worker was online would be rendered by it as the nearest legacy motion WITHOUT the end frame, reported as a
  success. Spot those by `videos.engine = 'kenburns@1'` on a row whose `settings` has a `camera` or an `end`.
- ffmpeg needs `zoompan`; `xfade` (end frames), `tmix` (crash zoom, whip pan) and `perspective` (orbits) widen what
  the worker publishes. A narrower ffmpeg just publishes fewer options; the app follows.
- A job the worker's engine cannot make fails `VALIDATION_FAILED / unsupported_setting` before any download; an end
  frame deleted before the worker starts fails `SOURCE_MISSING` ("The end image was deleted before the video started.").
- Test rounds: the V3 API and UI specs need the live worker stopped or on V3 code (a fresh V2 heartbeat narrows the
  capabilities and the specs fail fast with "A V2 video worker is running: update or stop it").

## 8. Talking videos (V4)

Switched on in the web app by `TALKING_ENABLED=true` (unset = off: POST /api/v1/videos/talking answers 503
`TALKING_DISABLED` and the app hides Make it talk). It needs `VIDEO_ENABLED` too. The worker's default types include
`generate_talking`.

1. **Migrate first.** Apply `0008_talking_videos` (`pnpm --filter web db:migrate`) before any V4 web build or V4
   worker uses the DB. A V4 video worker on an older DB exits 3 with `schema_too_old` before it claims anything.
2. **Engines.** `CLIPCART_TTS_ENGINE` (default `tones`) and `CLIPCART_TALKING_ENGINE` (default `audiopulse`), or
   `--tts-engine` / `--talking-engine`. `sapi` (the Windows voices) is for dev only: never set it in a production env.
   `kokoro_modal` / `ditto_modal` are the paid Modal engines and need `CLIPCART_REAL_MODELS=1`.
3. **Troubleshooting.** `talking_disabled reason=...` at startup means the default worker dropped talking jobs and
   kept the rest (`unknown_engine`, `ffmpeg_missing`, `tts_unavailable`, `no_voices`, `real_models_disabled`); queued
   talking videos then fail after 30 minutes. With `sapi`, `tts_voice_missing` lists the voice slots whose Windows voice
   is missing (Settings -> Time & language -> Speech; only SAPI5 "Desktop" voices count); jobs for those slots fail
   `VOICE_UNAVAILABLE`.
4. **Rollout.** A V2 worker never claims `generate_talking`; talking videos queued before the worker is updated time
   out after 30 minutes, as expected.
