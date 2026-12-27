"""Exercise the Pi SEACE entrypoint's source selection without live SEACE."""

import importlib.util
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def command(monkeypatch):
    monkeypatch.setitem(
        sys.modules, "fcntl", SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lambda *_: None)
    )
    path = Path(__file__).resolve().parents[3] / "scripts/seace-collect.py"
    spec = importlib.util.spec_from_file_location("seace_collect_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_run_pass_sends_scope_to_collector(command, monkeypatch):
    scopes = []

    async def refresh(region, year, *, publisher, kinds):
        scopes.append(kinds)
        return {kind: {"total": 1} for kind in kinds}

    cloud = SimpleNamespace(
        begin_run=lambda *_: "run",
        finish_run=lambda *_: None,
        fail_run=lambda *_: pytest.fail("unexpected failure"),
    )
    monkeypatch.setattr(command, "refresh_region", refresh)
    command.run_pass(cloud, "Arequipa", 2026, scope="notices")
    command.run_pass(cloud, "Arequipa", 2026, scope="core")
    command.run_pass(cloud, "Arequipa", 2026)
    assert scopes == [
        ("notices",),
        ("processes", "contracts"),
        ("notices", "processes", "contracts"),
    ]


def test_notice_schedule_skips_active_cooldown_before_cloud_connection(
    command, monkeypatch, tmp_path
):
    (tmp_path / "prod6-cooldown-until").write_text(str(time.time() + 600), encoding="ascii")
    monkeypatch.setenv("SEACE_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(
        sys, "argv", ["seace-collect.py", "--mode", "scheduled", "--scope", "notices"]
    )
    monkeypatch.setattr(command, "new_collector_cloud", lambda: pytest.fail("cloud opened"))
    assert command.main() == 0


def test_manual_refresh_rejects_partial_scope(command, monkeypatch):
    monkeypatch.setattr(
        sys, "argv", ["seace-collect.py", "--mode", "requests", "--scope", "notices"]
    )
    with pytest.raises(SystemExit) as caught:
        command.main()
    assert caught.value.code == 2


@pytest.mark.parametrize("failed", ["processes", "contracts"])
def test_core_refresh_keeps_independent_success_and_reports_failure(
    command, monkeypatch, tmp_path, failed
):
    monkeypatch.setenv("SEACE_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["seace-collect.py", "--mode", "scheduled", "--scope", "core"])
    calls, published, finished, failures = [], [], [], []

    async def refresh(region, year, *, publisher, kinds):
        calls.append(kinds)
        if failed in kinds:
            raise RuntimeError("HTTP 403")
        publisher(kinds[0], [], "2026-12-22T10:00:00-05:00", 1, 0)
        return {kinds[0]: {"total": 1}}

    cloud = SimpleNamespace(
        begin_run=lambda *_: len(calls),
        finish_run=lambda run, counts: finished.append(run),
        fail_run=lambda run, code: failures.append(run),
        close=lambda: None,
    )
    monkeypatch.setattr(command, "new_collector_cloud", lambda: cloud)
    monkeypatch.setattr(command, "refresh_region", refresh)
    monkeypatch.setattr(
        command,
        "publish_updates",
        lambda cloud, region, year, kind, *args, advance: (
            published.append(kind) or 1 if advance else 0
        ),
    )
    with pytest.raises(ExceptionGroup) as error:
        command.main()
    assert "HTTP 403" in str(error.value.exceptions[0])
    assert calls == [("processes",), ("contracts",)]
    assert published == [kind for kind in ("processes", "contracts") if kind != failed]
    assert len(finished) == len(failures) == 1
    assert finished != failures


@pytest.mark.parametrize("busy", [True, False])
def test_lock_contention_is_visible_and_bounded(command, monkeypatch, capsys, busy):
    attempts = []

    def flock(*_):
        attempts.append(1)
        if busy or len(attempts) == 1:
            raise BlockingIOError

    ticks = iter((0, 1, 95))
    monkeypatch.setattr(command.fcntl, "flock", flock)
    monkeypatch.setattr(
        command, "time", SimpleNamespace(monotonic=lambda: next(ticks), sleep=lambda _: None)
    )
    assert command.acquire(None, "scheduled", "core") is not busy
    output = capsys.readouterr().out
    assert len(attempts) == 2
    assert "waiting=lock_busy" in output
    assert ("deferred=lock_busy" if busy else "status=resumed") in output


def test_manual_partial_failure_still_publishes_contracts(command, monkeypatch, tmp_path):
    calls = []

    def run(*_, scope):
        calls.append(scope)
        if scope == "processes":
            raise RuntimeError("HTTP 403")
        return {scope: {}}

    monkeypatch.setattr(command, "run_pass", run)
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "all", tmp_path / "cooldown")
    assert calls == ["notices", "processes", "contracts"]


def test_scheduled_busy_reports_temporary_failure(command, monkeypatch, tmp_path):
    monkeypatch.setenv("SEACE_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["seace-collect.py", "--mode", "scheduled", "--scope", "core"])
    monkeypatch.setattr(command, "acquire", lambda *_: False)
    monkeypatch.setattr(command, "new_collector_cloud", lambda: pytest.fail("cloud opened"))
    assert command.main() == 75


@pytest.mark.parametrize(
    "reason", ["HTTP 403 en busqueda procesos", "HTTP 403 en peticion parcial"]
)
def test_process_denial_is_shared_and_does_not_block_other_sources(
    command, monkeypatch, tmp_path, reason
):
    calls = []
    clock = [1000.9]
    cooldown = tmp_path / "prod6-cooldown-until"

    def run(cloud, region, year, scope):
        calls.append(scope)
        if scope == "processes" and clock[0] < 2000:
            raise ExceptionGroup("group", [ExceptionGroup("mcp", [RuntimeError(reason)])])
        return {scope: {"total": 1}}

    monkeypatch.setattr(command, "run_pass", run)
    monkeypatch.setattr(command, "time", SimpleNamespace(time=lambda: clock[0]))
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "core", cooldown)
    assert calls == ["processes", "contracts"]
    assert not cooldown.exists()
    calls.clear()
    clock[0] += 1799
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "all", cooldown)
    assert calls == ["notices", "contracts"]
    clock[0] += 2
    assert "processes" in command.run_sources(None, "Arequipa", 2026, "core", cooldown)


def test_process_backoff_persists_resets_and_honours_longer_provider_delay(
    command, monkeypatch, tmp_path
):
    clock = [1000]
    cooldown = tmp_path / "prod6-cooldown-until"
    hold = tmp_path / "prod2-cooldown-until"
    error = RuntimeError("HTTP 403 en peticion parcial")

    def run(*args, scope):
        if error is not None:
            raise ExceptionGroup("mcp", [error])
        return {scope: {}}

    monkeypatch.setattr(command, "run_pass", run)
    monkeypatch.setattr(command, "time", SimpleNamespace(time=lambda: clock[0]))
    for seconds in (1800, 3600, 7200, 14400, 21600, 21600):
        with pytest.raises(ExceptionGroup):
            command.run_sources(None, "Arequipa", 2026, "processes", cooldown)
        assert int(hold.read_text()) == clock[0] + seconds
        clock[0] += seconds

    error = None
    assert command.run_sources(None, "Arequipa", 2026, "processes", cooldown) == {"processes": {}}
    assert not hold.exists()
    error = command.IncompleteProcesses([], 1, denied=True)
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "processes", cooldown)
    assert int(hold.read_text()) == clock[0] + 1800
    clock[0] += 1800
    error = RuntimeError("provider busy")
    error.status = 429
    error.retry_after = 36000
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "processes", cooldown)
    assert int(hold.read_text()) == clock[0] + 36000


def test_scheduled_defer_skips_only_processes_and_keeps_existing_hold(
    command, monkeypatch, tmp_path, capsys
):
    hold = tmp_path / "prod2-cooldown-until"
    deadline = str(int(time.time()) + 12345)
    hold.write_text(deadline)
    calls = []
    monkeypatch.setenv("SEACE_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["seace-collect.py", "--mode", "scheduled", "--scope", "core"])
    monkeypatch.setattr(command, "new_collector_cloud", lambda: SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(command, "run_pass", lambda *a, scope: calls.append(scope) or {scope: {}})
    assert command.main() == 0
    assert calls == ["contracts"]
    assert "deferred=" in capsys.readouterr().out
    assert hold.read_text() == deadline

    def fail_contracts(*args, scope):
        raise RuntimeError("contract failure")

    monkeypatch.setattr(command, "run_pass", fail_contracts)
    with pytest.raises(ExceptionGroup) as caught:
        command.main()
    assert str(caught.value.exceptions[0]) == "contract failure"


def test_unrelated_failures_do_not_trigger_process_pause(command):
    assert command.process_rejection(command.IncompleteProcesses([], 1, denied=True)) == (403, 0)
    assert command.process_rejection(command.IncompleteProcesses([], 1)) == (0, 0)
    assert command.process_rejection(RuntimeError("HTTP 500 en busqueda procesos")) == (0, 0)
    assert command.process_rejection(RuntimeError("HTTP 403 en contratos")) == (0, 0)


def test_group_preserves_longest_provider_wait(command):
    group = ExceptionGroup(
        "mcp",
        [
            command.IncompleteProcesses([], 2, denied=True, retry_after=300),
            command.IncompleteProcesses([], 1, status=503, retry_after=9000),
            RuntimeError("irrelevant"),
        ],
    )
    assert command.process_rejection(group) == (503, 9000)


def test_unreadable_step_still_defers_processes_and_runs_contracts(command, monkeypatch, tmp_path):
    calls = []
    hold = tmp_path / "prod2-cooldown-until"
    step = tmp_path / "prod2-cooldown-step"
    step.write_text("invalid", encoding="ascii")

    def run(*args, scope):
        calls.append(scope)
        if scope == "processes":
            raise command.IncompleteProcesses([], 1, status=429, retry_after=2500)
        return {scope: {}}

    monkeypatch.setattr(command, "run_pass", run)
    monkeypatch.setattr(command, "time", SimpleNamespace(time=lambda: 1000))
    with pytest.raises(ExceptionGroup):
        command.run_sources(None, "Arequipa", 2026, "core", tmp_path / "prod6-cooldown-until")
    assert calls == ["processes", "contracts"]
    assert hold.read_text() == "3500"
    assert step.read_text() == "1"
