# Runbook: the laptop GPU worker in the background

Everything here runs in Windows PowerShell from `python\local_gpu\` of the checkout you want the worker to run from.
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
