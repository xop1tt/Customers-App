"""Файлы миграций пригодны для учёта истории Supabase CLI (пакет A2) и скрипт применения защищён от ошибок."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "supabase" / "migrations").glob("*.sql"))
SCRIPT = (ROOT / "supabase" / "scripts" / "migrate.sh").read_text(encoding="utf-8")


def test_file_names_are_cli_versions_and_unique():
    versions = []
    for f in MIGRATIONS:
        m = re.fullmatch(r"(\d{14})_[a-z0-9_]+\.sql", f.name)
        assert m, f"{f.name}: нужен вид ГГГГММДДччммсс_имя.sql"
        versions.append(m.group(1))
    assert len(versions) == len(set(versions)), "версии миграций повторяются"
    assert versions == sorted(versions)


def test_register_marks_only_migrations_applied_by_hand_before_a2():
    until = re.search(r"^MANUAL_UNTIL=(\d{14})$", SCRIPT, re.M).group(1)
    assert until == "20261111100000"
    assert any(f.name.startswith(until) for f in MIGRATIONS), "граница — существующая миграция"
    assert "awk -v m=\"$MANUAL_UNTIL\" '$1 <= m'" in SCRIPT


def test_script_refuses_push_without_history_and_register_twice():
    push = SCRIPT.split("  push)")[1].split(";;")[0]
    register = SCRIPT.split("  register)")[1].split(";;")[0]
    history = SCRIPT.split("check_history() {")[1].split("\n}\n")[0]
    assert push.lstrip().startswith("check_history") and 'if [[ -z "$applied" ]]' in history and "return 1" in history
    assert push.index("--dry-run") < push.index('db push --db-url "$DB_URL"\n')
    assert 'if [[ "$(applied_count)" != "0" ]]' in register and "exit 1" in register
    assert "set -euo pipefail" in SCRIPT and "echo \"$DB_URL\"" not in SCRIPT


# ------------------------------------------------------------------ push сверяет историю с файлами (аудит v2, N1)

import os
import subprocess
import sys

import pytest

SCRIPT_PATH = ROOT / "supabase" / "scripts" / "migrate.sh"
VERSIONS = [f.name.split("_")[0] for f in MIGRATIONS]


def run_push(tmp_path, applied: list[str]) -> subprocess.CompletedProcess:
    """migrate.sh push с подменёнными psql (история = applied) и npx (пишет вызовы CLI в журнал)."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (tmp_path / "applied").write_text("\n".join(applied), encoding="utf-8")
    calls = tmp_path / "calls"
    (bin_dir / "psql").write_text(f"#!/bin/sh\ncat '{tmp_path / 'applied'}'\n", encoding="utf-8")
    (bin_dir / "npx").write_text(f"#!/bin/sh\necho \"$*\" >> '{calls}'\n", encoding="utf-8")
    for f in bin_dir.iterdir():
        f.chmod(0o755)
    env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "DB_URL": "postgres://test"}
    r = subprocess.run(["bash", str(SCRIPT_PATH), "push"], env=env, capture_output=True, text=True, timeout=60)
    r.calls = calls.read_text(encoding="utf-8").splitlines() if calls.exists() else []  # type: ignore[attr-defined]
    return r


needs_bash = pytest.mark.skipif(sys.platform == "win32", reason="скрипт выполняется в ubuntu-раннере")


@needs_bash
def test_push_refuses_empty_history(tmp_path):
    r = run_push(tmp_path, [])
    assert r.returncode == 1 and "История миграций пуста" in r.stdout
    assert r.calls == []


@needs_bash
def test_push_applies_only_newer_migrations(tmp_path):
    r = run_push(tmp_path, VERSIONS[:-1])
    assert r.returncode == 0, r.stdout + r.stderr
    assert f"Ждут применения: {VERSIONS[-1]}" in r.stdout
    assert any("--dry-run" in c for c in r.calls)
    assert any(c.endswith("db push --db-url postgres://test") for c in r.calls)


@needs_bash
def test_push_with_complete_history_does_nothing(tmp_path):
    r = run_push(tmp_path, VERSIONS)
    assert r.returncode == 0 and "Новых миграций нет" in r.stdout
    assert r.calls == []


@needs_bash
def test_push_refuses_a_gap_in_history(tmp_path):
    """Старая миграция не записана (применена вручную или пропущена): push не применяет её молча не по порядку."""
    applied = VERSIONS[:3] + VERSIONS[4:-1]
    r = run_push(tmp_path, applied)
    assert r.returncode == 1 and VERSIONS[3] in r.stdout and "не записаны в истории" in r.stdout
    assert r.calls == []


@needs_bash
def test_push_refuses_history_with_unknown_versions(tmp_path):
    r = run_push(tmp_path, VERSIONS + ["29991231235959"])
    assert r.returncode == 1 and "29991231235959" in r.stdout
    assert r.calls == []
