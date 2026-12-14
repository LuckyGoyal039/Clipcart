"""Adopted from the hostile round (tester 3): ai_worker/local_gpu/service/*.ps1 reviewed statically and with -DryRun ONLY (plan §3.2).

Never registers a task, never passes -StartNow, never runs the supervisor. Every DryRun uses a random task name.
"""
from __future__ import annotations

import ctypes
import os
import re
import shutil
import subprocess
import sys
import uuid
from ctypes import wintypes
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell scripts")

WT = Path(__file__).resolve().parents[3]
LOCAL_GPU = WT / "ai_worker" / "local_gpu"
SERVICE = LOCAL_GPU / "service"
INSTALL = SERVICE / "install-worker-task.ps1"
UNINSTALL = SERVICE / "uninstall-worker-task.ps1"
SUPERVISOR = SERVICE / "run-worker-service.ps1"
CONTROL = SERVICE / "worker-control.ps1"
ALL = [INSTALL, UNINSTALL, SUPERVISOR, CONTROL]
LOCALAPPDATA = os.environ["LOCALAPPDATA"]


def ps(*args: str, timeout: float = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", *args],
                          capture_output=True, text=True, timeout=timeout)


def task_exists(name: str) -> bool:
    r = ps("-Command", f"if (Get-ScheduledTask -TaskName '{name}' -ErrorAction SilentlyContinue) {{ exit 1 }} else {{ exit 0 }}")
    return r.returncode == 1


def dry_install(script: Path = INSTALL, *extra: str) -> tuple[subprocess.CompletedProcess[str], str]:
    name = f"ClipCart H3 DryRun {uuid.uuid4().hex[:8]}"
    r = ps("-File", str(script), "-TaskName", name, "-DryRun", *extra)
    return r, name


def argv(cmdline: str) -> list[str]:
    """Split a Windows command line exactly like the C runtime of powershell.exe does (CommandLineToArgvW)."""
    f = ctypes.windll.shell32.CommandLineToArgvW
    f.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
    f.restype = ctypes.POINTER(wintypes.LPWSTR)
    n = ctypes.c_int()
    p = f("powershell.exe " + cmdline, ctypes.byref(n))
    try:
        return [p[i] for i in range(1, n.value)]
    finally:
        ctypes.windll.kernel32.LocalFree(p)


def action_args(out: str) -> str:
    m = re.search(r"^Action\s*:\s*powershell\.exe (.*)$", out, re.M)
    assert m, out
    return m.group(1).strip()


def code_lines(p: Path) -> list[str]:
    return [l for l in p.read_text("utf-8").splitlines() if l.strip() and not l.lstrip().startswith("#")]


# ---------- static ----------

@pytest.mark.parametrize("script", ALL, ids=lambda p: p.name)
def test_parses_with_windows_powershell_51(script: Path):
    cmd = ("$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile("
           f"'{script}',[ref]$t,[ref]$e); if ($e.Count) {{ $e | % {{ $_.Message }}; exit 1 }}")
    r = ps("-Command", cmd)
    assert r.returncode == 0, r.stdout + r.stderr


@pytest.mark.parametrize("script", ALL, ids=lambda p: p.name)
def test_pure_ascii_no_bom(script: Path):
    # plan §5: UTF-8 without a BOM. PS 5.1 reads BOM-less files as ANSI, so anything non-ASCII would be garbled.
    raw = script.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    assert all(b < 0x80 for b in raw), [i for i, b in enumerate(raw) if b >= 0x80][:5]


@pytest.mark.parametrize("script", ALL, ids=lambda p: p.name)
def test_no_stderr_append_and_no_env_file_read(script: Path):
    text = script.read_text("utf-8")
    assert "2>>" not in text
    for line in code_lines(script):
        assert ".env.local" not in line and "Get-Content $EnvFile" not in line, line


def test_supervisor_first_statement_lowers_its_own_priority_and_sets_env():
    lines = code_lines(SUPERVISOR)
    # skip the param block
    body = lines[next(i for i, l in enumerate(lines) if l.strip() == ")") + 1:]
    body = [l for l in body if not l.strip().startswith("$ErrorActionPreference")]
    assert body[0].strip() == '(Get-Process -Id $PID).PriorityClass = "BelowNormal"', body[0]
    assert '$env:CLIPCART_WORKER_PRIORITY = "below_normal"' in body[1]


def test_supervisor_single_instance_mutex_and_no_heartbeat_check():
    text = SUPERVISOR.read_text("utf-8")
    assert r'"Local\ClipCartWorkerSupervisor"' in text
    assert "System.Threading.Mutex" in text and "WaitOne(0)" in text
    assert "worker_heartbeats" not in text and "heartbeat" not in text.lower().replace("no heartbeat", "")


def test_supervisor_launches_uv_frozen_no_sync_without_a_new_window_and_redirects_both_streams():
    text = SUPERVISOR.read_text("utf-8")
    assert '"run --frozen --no-sync clipcart-local-worker"' in text
    assert "NoNewWindow = $true" in text
    assert "RedirectStandardOutput" in text and "RedirectStandardError" in text
    assert re.search(r'worker-\$stamp\.out\.log', text) and re.search(r'worker-\$stamp\.err\.log', text)
    assert "supervisor.log" in text


def test_supervisor_exit_code_table_and_backoff_match_the_plan():
    text = SUPERVISOR.read_text("utf-8")
    assert re.search(r"\b3\s*\{[^}]*Wait-Seconds 600", text)
    assert re.search(r"\b4\s*\{[^}]*Wait-Seconds 60\b", text)
    assert re.search(r"\b5\s*\{[^}]*Wait-Seconds 10\b", text)
    assert re.search(r"\b41\s*\{[^}]*exit", text)
    assert "@(10, 30, 60, 120, 300)" in text
    assert re.search(r"\$uptime -ge 1800\)\s*\{\s*\$crashes = 0", text)
    # 0 = run again: no wait in the 0 branch
    assert re.search(r"\b0\s*\{\s*\$crashes = 0\s*\}", text)


def test_supervisor_stop_file_pauses_30_s_before_starting_anything():
    text = SUPERVISOR.read_text("utf-8")
    loop = text[text.index("while ($true)"):]
    assert loop.index("Test-Path -LiteralPath $StopFile") < loop.index("Start-Process")
    assert re.search(r"Test-Path -LiteralPath \$StopFile\)\s*\{[^}]*Wait-Seconds 30", loop)


def test_supervisor_handles_missing_uv_by_logging_and_exiting_instead_of_throwing():
    text = SUPERVISOR.read_text("utf-8")
    assert "Get-Command uv -ErrorAction SilentlyContinue" in text
    m = re.search(r"if \(\$null -eq \$uv\) \{([^}]*)\}", text)
    assert m and "Write-Log" in m.group(1) and "uv" in m.group(1) and "exit" in m.group(1)


def test_supervisor_has_the_plans_test_params():
    # plan §3.2 names one -WorkerCommand; the supervisor takes the program and its arguments separately
    # (-WorkerExe, -WorkerArgs) so a path with spaces needs no nested quoting.
    r = ps("-Command", f"(Get-Command '{SUPERVISOR}').Parameters.Keys -join ','")
    keys = set(r.stdout.strip().split(","))
    missing = {"WorkerExe", "WorkerArgs", "MaxRuns", "SleepScale", "LogDir", "StopFile"} - keys
    assert not missing, f"missing params {missing}; has {sorted(keys)}"


def test_supervisor_prunes_worker_logs_older_than_14_days():
    text = SUPERVISOR.read_text("utf-8")
    assert "[int]$KeepLogDays = 14" in text
    assert re.search(r'-Filter "worker-\*\.log"', text)


def test_defaults_agree_across_scripts_and_the_python_worker():
    stop = r'"$env:LOCALAPPDATA\clipcart\worker.stop"'
    logs = r'"$env:LOCALAPPDATA\clipcart\logs"'
    venv = r'"$env:LOCALAPPDATA\clipcart\venv-gpu"'
    for s in (SUPERVISOR, UNINSTALL, CONTROL):
        assert stop in s.read_text("utf-8"), s.name
        assert logs in s.read_text("utf-8"), s.name
    for s in (SUPERVISOR, INSTALL):
        assert venv in s.read_text("utf-8"), s.name
    assert r"clipcart\venv-gpu" in (LOCAL_GPU / "start-worker.ps1").read_text("utf-8")
    svc = (LOCAL_GPU / "src" / "clipcart_local" / "service.py").read_text("utf-8")
    assert '"worker.stop"' in svc and '"gpu.lock"' in svc
    # the uninstaller waits on the pid file the supervisor writes
    assert '"worker.pid"' in SUPERVISOR.read_text("utf-8") and '"worker.pid"' in UNINSTALL.read_text("utf-8")


def test_install_dry_run_exits_before_any_registration_or_start():
    text = INSTALL.read_text("utf-8")
    i_dry = text.index("if ($DryRun)")
    for call in ("New-ScheduledTaskAction", "Register-ScheduledTask -TaskName", "Start-ScheduledTask"):
        assert text.index(call) > i_dry, call
    dry_block = text[i_dry:text.index("}", text.index("exit 0", i_dry))]
    assert "exit 0" in dry_block
    assert "Register-ScheduledTask" not in dry_block and "Start-ScheduledTask" not in dry_block


def test_install_real_path_is_idempotent_and_uses_the_planned_settings():
    text = INSTALL.read_text("utf-8")
    reg = text[text.index("Register-ScheduledTask -TaskName"):]
    assert "-Force" in reg.split("Write-Output")[0], "re-running must update the task in place"
    assert "-AtLogOn" in text and '$trigger.Delay = "PT1M"' in text
    assert "-LogonType Interactive -RunLevel Limited" in text
    assert "-ExecutionTimeLimit ([TimeSpan]::Zero)" in text
    assert "-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)" in text
    assert "-MultipleInstances IgnoreNew" in text and "-StartWhenAvailable" in text and "-DontStopIfGoingOnBatteries" in text
    assert "-WorkingDirectory $PSScriptRoot" in text
    assert "-Password" not in text and "Highest" not in text


def test_uninstall_order_stop_file_wait_unregister_then_remove_stop_file():
    text = UNINSTALL.read_text("utf-8")
    i_dry = text.index("if ($DryRun)")
    i_set = text.index("Set-Content -Path $StopFile")
    i_wait = text.index("while ((Get-Date) -lt $deadline)")
    i_stop = text.index("Stop-ScheduledTask")
    i_unreg = text.index("Unregister-ScheduledTask")
    i_rm = text.index("Remove-Item -LiteralPath $StopFile")
    assert i_dry < i_set < i_wait < i_stop < i_unreg < i_rm
    assert "[int]$WaitMinutes = 15" in text
    assert re.search(r"if \(-not \$Force\)\s*\{\s*\$deadline", text)


def test_worker_control_commands():
    text = CONTROL.read_text("utf-8")
    assert '[ValidateSet("pause", "resume", "status", "logs")]' in text
    pause = text[text.index('"pause" {'):text.index('"resume" {')]
    resume = text[text.index('"resume" {'):text.index('"status" {')]
    assert "Set-Content -Path $StopFile" in pause
    assert "Remove-Item -LiteralPath $StopFile" in resume


# ---------- -DryRun runs ----------

def test_install_dry_run_prints_the_plan_and_registers_nothing():
    r, name = dry_install()
    assert r.returncode == 0, r.stderr
    out = r.stdout
    assert "DRY RUN: nothing is registered." in out
    for needle in ("AtLogOn", "delay 00:01:00", "IgnoreNew", "RestartCount 3", "ExecutionTimeLimit", "00:00:00",
                   "LogonType Interactive, RunLevel Limited", "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File"):
        assert needle in out, needle
    assert re.search(r"StartWhenAvailable\s*:\s*True", out)
    assert re.search(r"DisallowStartIfOnBatteries\s*:\s*True", out)
    assert re.search(r"StopIfGoingOnBatteries\s*:\s*False", out)
    assert f"{os.environ['USERDOMAIN']}\\{os.environ['USERNAME']}" in out
    assert not task_exists(name)


def test_install_dry_run_allow_on_battery():
    r, name = dry_install(INSTALL, "-AllowOnBattery")
    assert r.returncode == 0
    assert re.search(r"DisallowStartIfOnBatteries\s*:\s*False", r.stdout)
    assert not task_exists(name)


def test_install_dry_run_twice_is_identical_apart_from_the_name():
    a, na = dry_install()
    b, nb = dry_install()
    assert a.stdout.replace(na, "X") == b.stdout.replace(nb, "X")


def test_install_dry_run_action_points_at_the_absolute_supervisor_path():
    r, _ = dry_install()
    args = argv(action_args(r.stdout))
    assert args[:6] == ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File"]
    assert Path(args[6]) == SUPERVISOR
    assert args[7:] == ["-VenvPath", rf"{LOCALAPPDATA}\clipcart\venv-gpu"]


@pytest.fixture()
def spaced_copy(tmp_path: Path):
    d = tmp_path / "My Projects (h3)" / "clip cart" / "service"
    shutil.copytree(SERVICE, d)
    yield d


def test_install_dry_run_from_a_path_with_spaces_and_parens(spaced_copy: Path):
    r, name = dry_install(spaced_copy / "install-worker-task.ps1")
    assert r.returncode == 0, r.stderr
    args = argv(action_args(r.stdout))
    assert args[args.index("-File") + 1] == str(spaced_copy / "run-worker-service.ps1")
    assert not task_exists(name)


def test_install_dry_run_venv_and_env_file_with_spaces_survive_quoting(tmp_path: Path):
    venv = str(tmp_path / "venv dir" / "venv gpu")
    env = str(tmp_path / "env dir" / "my .env.local")
    r, name = dry_install(INSTALL, "-VenvPath", venv, "-EnvFile", env)
    assert r.returncode == 0, r.stderr
    args = argv(action_args(r.stdout))
    assert args[args.index("-VenvPath") + 1] == venv
    assert args[args.index("-EnvFile") + 1] == env
    assert not task_exists(name)


def test_install_dry_run_venv_path_with_a_trailing_backslash(tmp_path: Path):
    # A folder path typed (or tab-completed) with a trailing "\" must still reach the supervisor intact.
    venv = str(tmp_path / "venv dir") + "\\"
    r, name = dry_install(INSTALL, "-VenvPath", venv)
    assert r.returncode == 0, r.stderr
    args = argv(action_args(r.stdout))
    assert "-VenvPath" in args, args
    got = args[args.index("-VenvPath") + 1]
    assert got.rstrip("\\") == venv.rstrip("\\"), f"supervisor would get {got!r}"
    assert not task_exists(name)


def test_install_dry_run_fails_cleanly_when_the_supervisor_is_missing(tmp_path: Path):
    lone = tmp_path / "lone dir"
    lone.mkdir()
    shutil.copy(INSTALL, lone / "install-worker-task.ps1")
    r, name = dry_install(lone / "install-worker-task.ps1")
    assert r.returncode != 0
    assert "missing" in (r.stdout + r.stderr) and "run-worker-service.ps1" in (r.stdout + r.stderr)
    assert not task_exists(name)


def test_uninstall_dry_run_with_no_task_changes_nothing(tmp_path: Path):
    stop = tmp_path / "stop dir" / "worker.stop"
    name = f"ClipCart H3 None {uuid.uuid4().hex[:8]}"
    r = ps("-File", str(UNINSTALL), "-TaskName", name, "-StopFile", str(stop), "-LogDir", str(tmp_path / "logs"), "-DryRun")
    assert r.returncode == 0, r.stderr
    assert "nothing to remove" in r.stdout
    assert not stop.exists() and not stop.parent.exists()
    assert not (tmp_path / "logs").exists()


def test_dry_runs_never_touch_the_real_stop_file_or_gpu_lock():
    real_stop = Path(LOCALAPPDATA) / "clipcart" / "worker.stop"
    lock = Path(LOCALAPPDATA) / "clipcart" / "gpu.lock"
    before = (real_stop.exists(), lock.stat().st_mtime if lock.exists() else None)
    dry_install()
    ps("-File", str(UNINSTALL), "-TaskName", f"ClipCart H3 None {uuid.uuid4().hex[:8]}", "-DryRun")
    after = (real_stop.exists(), lock.stat().st_mtime if lock.exists() else None)
    assert before == after
