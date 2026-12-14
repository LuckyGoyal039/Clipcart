"""The Windows service scripts (PowerShell): they parse, the installer's dry run, and the supervisor's restart
rules with a stand-in worker. Nothing here registers a task or touches the real worker, logs or stop file
(every test passes its own log dir, stop file and mutex name).

Opt-in (CLIPCART_TEST_SCHEDULER=1): really registers a DISABLED test task under a random name, checks its
settings, then removes it with the uninstaller.
"""

from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell scripts")

LOCAL_GPU = Path(__file__).resolve().parents[1]
SERVICE = LOCAL_GPU / "service"
SCRIPTS = sorted([*SERVICE.glob("*.ps1"), LOCAL_GPU / "start-worker.ps1", LOCAL_GPU / "sweep.ps1"])


def ps(*args: str, timeout: float = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", *args],
                          capture_output=True, text=True, timeout=timeout)


def ps_file(script: Path, *args: str, timeout: float = 120) -> subprocess.CompletedProcess[str]:
    return ps("-File", str(script), *args, timeout=timeout)


def test_every_script_is_present():
    names = {p.name for p in SCRIPTS}
    assert {"run-worker-service.ps1", "install-worker-task.ps1", "uninstall-worker-task.ps1", "worker-control.ps1",
            "start-worker.ps1", "sweep.ps1"} <= names


@pytest.mark.parametrize("script", SCRIPTS, ids=lambda p: p.name)
def test_script_is_clean(script: Path):
    raw = script.read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf"), "UTF-8 without a BOM"
    text = raw.decode("utf-8")
    assert "2>>" not in text, "never append stderr with 2>> (PowerShell 5.1 wraps it in error records)"
    for line in text.splitlines():
        code = line.split("#", 1)[0]
        assert ".env" not in code, f"scripts never read the env file: {line.strip()}"


def test_scripts_parse():
    paths = ",".join(f"'{p}'" for p in SCRIPTS)
    cmd = (f"$bad = 0; foreach ($f in @({paths})) {{ $t = $null; $e = $null; "
           "[void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$t, [ref]$e); "
           "if ($e.Count -gt 0) { $bad++; Write-Output \"$f : $($e[0].Message)\" } }; exit $bad")
    r = ps("-Command", cmd)
    assert r.returncode == 0, r.stdout + r.stderr


def test_install_dry_run_registers_nothing():
    name = f"ClipCart Test DryRun {uuid.uuid4().hex[:8]}"
    r = ps_file(SERVICE / "install-worker-task.ps1", "-TaskName", name, "-DryRun")
    assert r.returncode == 0, r.stderr
    out = r.stdout
    for needle in ("DRY RUN", "AtLogOn", "delay 00:01:00", "IgnoreNew", "RestartCount 3", "ExecutionTimeLimit",
                   "00:00:00", "Interactive", "Limited", "run-worker-service.ps1", "-WindowStyle Hidden",
                   "DisallowStartIfOnBatteries : True"):
        assert needle in out, needle
    q = ps("-Command", f"if (Get-ScheduledTask -TaskName '{name}' -ErrorAction SilentlyContinue) {{ exit 1 }} else {{ exit 0 }}")
    assert q.returncode == 0, "the dry run must not register a task"


def test_install_dry_run_trims_a_trailing_backslash():
    name = f"ClipCart Test DryRun {uuid.uuid4().hex[:8]}"
    r = ps_file(SERVICE / "install-worker-task.ps1", "-TaskName", name, "-DryRun",
                "-VenvPath", r"C:\venvs\clipcart" + "\\", "-EnvFile", r"C:\cfg\env" + "\\")
    assert r.returncode == 0, r.stderr
    assert r'-VenvPath "C:\venvs\clipcart"' in r.stdout and r'-EnvFile "C:\cfg\env"' in r.stdout, r.stdout


# ---------------------------------------------------------------- supervisor
@pytest.fixture
def sup(tmp_path: Path):
    logs = tmp_path / "logs"
    stop = tmp_path / "worker.stop"
    mutex = f"Local\\ClipCartTest-{uuid.uuid4().hex}"

    def run(worker_py: str, *extra: str, mutex_name: str = mutex,
            timeout: float = 120) -> tuple[subprocess.CompletedProcess[str], str]:
        script = tmp_path / "fake_worker.py"
        script.write_text(worker_py, encoding="utf-8")
        assert " " not in str(script)
        r = ps_file(SERVICE / "run-worker-service.ps1", "-LogDir", str(logs), "-StopFile", str(stop),
                    "-MutexName", mutex_name, "-WorkerExe", sys.executable, "-WorkerArgs", str(script),
                    "-SleepScale", "0", *extra, timeout=timeout)
        log = (logs / "supervisor.log").read_text(encoding="utf-8-sig") if (logs / "supervisor.log").exists() else ""
        return r, log

    run.stop = stop  # type: ignore[attr-defined]
    run.tmp = tmp_path  # type: ignore[attr-defined]
    return run


def test_supervisor_backs_off_after_a_crash(sup):
    r, log = sup("import sys; sys.exit(7)", "-MaxRuns", "2")
    assert r.returncode == 0, r.stderr
    assert log.count("start run=") == 2
    assert "exit code=7" in log and "crash backoff 10s (crash 1)" in log and "crash backoff 30s (crash 2)" in log


def test_supervisor_exits_on_41(sup):
    r, log = sup("import sys; sys.exit(41)", "-MaxRuns", "5")
    assert r.returncode == 0, r.stderr
    assert log.count("start run=") == 1 and "supervisor exiting" in log


def test_supervisor_waits_while_the_stop_file_exists(sup):
    sup.stop.write_text("paused")
    r, log = sup("import sys; sys.exit(0)", "-MaxRuns", "2")
    assert r.returncode == 0, r.stderr
    assert "start run=" not in log and log.count("paused (stop file present)") == 2


def test_supervisor_redirects_worker_output_and_cleans_the_pid_file(sup):
    r, log = sup("import sys; print('hello out'); print('hello err', file=sys.stderr); sys.exit(0)", "-MaxRuns", "1")
    assert r.returncode == 0, r.stderr
    logs = sup.tmp / "logs"
    outs = list(logs.glob("worker-*.out.log"))
    errs = list(logs.glob("worker-*.err.log"))
    assert outs and "hello out" in outs[0].read_text()
    assert errs and "hello err" in errs[0].read_text()
    assert not (logs / "worker.pid").exists()


def test_supervisor_lowers_the_real_child_priority(sup):
    out = sup.tmp / "prio.txt"
    worker = (
        "import ctypes, os\n"
        "from ctypes import wintypes\n"
        "k = ctypes.WinDLL('kernel32')\n"
        "k.GetCurrentProcess.restype = wintypes.HANDLE\n"
        "k.GetPriorityClass.argtypes = [wintypes.HANDLE]\n"
        "k.GetPriorityClass.restype = wintypes.DWORD\n"
        f"open(r'{out}', 'w').write('%x %s' % (k.GetPriorityClass(k.GetCurrentProcess()), os.environ.get('CLIPCART_WORKER_PRIORITY')))\n"
    )
    r, log = sup(worker, "-MaxRuns", "1")
    assert r.returncode == 0, r.stderr
    prio, env = out.read_text().split()
    assert int(prio, 16) == 0x4000 and env == "below_normal"


def test_a_second_supervisor_exits_at_once(sup, tmp_path):
    # hold the same named mutex from another process, then start the supervisor
    mutex = f"Local\\ClipCartTest-{uuid.uuid4().hex}"
    holder = subprocess.Popen(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
         f"$m = New-Object System.Threading.Mutex($true, '{mutex}'); Write-Output 'held'; Start-Sleep -Seconds 30"],
        stdout=subprocess.PIPE, text=True)
    try:
        assert holder.stdout is not None and holder.stdout.readline().strip() == "held"
        r, log = sup("import sys; sys.exit(0)", "-MaxRuns", "1", mutex_name=mutex)
        assert "another supervisor is already running" in log and "start run=" not in log
    finally:
        holder.kill()


@pytest.mark.skipif(os.environ.get("CLIPCART_TEST_SCHEDULER") != "1", reason="opt-in: registers a real (disabled) test task")
def test_real_install_and_uninstall_of_a_test_task(tmp_path):
    name = f"ClipCart Test Task {uuid.uuid4().hex[:8]}"
    try:
        r = ps_file(SERVICE / "install-worker-task.ps1", "-TaskName", name)
        assert r.returncode == 0, r.stderr
        # disable it at once so it can never start at a logon, then read its settings back
        q = ps("-Command", (
            f"$t = Disable-ScheduledTask -TaskName '{name}'; "
            "Write-Output ('state=' + $t.State); "
            "Write-Output ('limit=' + $t.Settings.ExecutionTimeLimit); "
            "Write-Output ('restart=' + $t.Settings.RestartCount); "
            "Write-Output ('multi=' + $t.Settings.MultipleInstances); "
            "Write-Output ('logon=' + $t.Principal.LogonType); "
            "Write-Output ('level=' + $t.Principal.RunLevel); "
            "Write-Output ('trigger=' + $t.Triggers[0].CimClass.CimClassName + ' ' + $t.Triggers[0].Delay); "
            "Write-Output ('battery=' + $t.Settings.DisallowStartIfOnBatteries + ' ' + $t.Settings.StopIfGoingOnBatteries)"))
        out = q.stdout
        assert "state=Disabled" in out and "limit=PT0S" in out and "restart=3" in out and "multi=IgnoreNew" in out
        assert "logon=Interactive" in out and "level=Limited" in out
        assert "MSFT_TaskLogonTrigger PT1M" in out and "battery=True False" in out
        # install again: idempotent update
        assert ps_file(SERVICE / "install-worker-task.ps1", "-TaskName", name).returncode == 0
        ps("-Command", f"Disable-ScheduledTask -TaskName '{name}' | Out-Null")
    finally:
        r = ps_file(SERVICE / "uninstall-worker-task.ps1", "-TaskName", name, "-Force",
                    "-StopFile", str(tmp_path / "worker.stop"), "-LogDir", str(tmp_path / "logs"))
        gone = ps("-Command", f"if (Get-ScheduledTask -TaskName '{name}' -ErrorAction SilentlyContinue) {{ exit 1 }} else {{ exit 0 }}")
    assert r.returncode == 0, r.stderr
    assert gone.returncode == 0, "the test task must be removed"
    assert not (tmp_path / "worker.stop").exists()
