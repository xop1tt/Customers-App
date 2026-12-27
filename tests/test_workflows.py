"""Статический аудит GitHub Actions: закреплённые SHA, минимальные права, защита от параллельных запусков."""
import base64
import re
from pathlib import Path

import yaml

WF = Path(__file__).resolve().parents[1] / ".github" / "workflows"


def load(name):
    return yaml.safe_load((WF / name).read_text(encoding="utf-8"))


def test_actions_pinned_by_full_sha():
    for f in WF.glob("*.yml"):
        for line in f.read_text(encoding="utf-8").splitlines():
            if "uses:" in line:
                ref = line.split("uses:")[1].split("#")[0].strip()
                assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", ref), f"{f.name}: {ref}"


def test_minimal_permissions_everywhere():
    for f in WF.glob("*.yml"):
        assert yaml.safe_load(f.read_text(encoding="utf-8"))["permissions"] == {"contents": "read"}, f.name


def test_tests_workflow_has_no_secrets_and_no_pull_request_target():
    text = (WF / "tests.yml").read_text(encoding="utf-8")
    assert "secrets." not in text and "pull_request_target" not in text


def test_inputs_not_interpolated_into_shell():
    for f in WF.glob("*.yml"):
        wf = yaml.safe_load(f.read_text(encoding="utf-8"))
        for job in wf["jobs"].values():
            for step in job["steps"]:
                assert "${{ inputs." not in step.get("run", ""), f"{f.name}: inputs в run — риск инъекции"


def test_no_data_files_tracked():
    gi = (WF.parents[1] / ".gitignore").read_text()
    for pattern in ("state/", "*.db", "*.csv", ".env"):
        assert pattern in gi


def test_automerge_only_for_dependabot_without_checkout():
    text = (WF / "dependabot-automerge.yml").read_text(encoding="utf-8")
    assert "dependabot[bot]" in text and "actions/checkout" not in text


def test_elevated_permissions_only_in_expected_jobs():
    allowed = {"release.yml": {"publish"}, "dependabot-automerge.yml": {"automerge"}, "wiki.yml": {"publish"},
               # CodeQL загружает результаты во вкладку Security.
               "codeql.yml": {"analyze"},
               # Робот сортировки отчётов о сбоях ставит ярлыки, комментирует и открывает задачи (ADR-107).
               "crash-triage.yml": {"triage"},
               }
    for f in WF.glob("*.yml"):
        wf = yaml.safe_load(f.read_text(encoding="utf-8"))
        for name, job in wf["jobs"].items():
            if "permissions" in job:
                assert name in allowed.get(f.name, set()), f"{f.name}:{name} повышает права"


def test_wiki_publishes_only_from_main():
    wf = load("wiki.yml")
    on = wf[True]
    assert set(on) == {"push", "workflow_dispatch"}
    assert on["push"]["branches"] == ["main"]
    assert wf["jobs"]["publish"]["permissions"] == {"contents": "write"}


def test_codeql_runs_on_pull_requests_without_swift():
    # Приложение целиком на Rust и TypeScript: анализ быстрый и идёт в каждом PR; Swift-кода в репозитории больше нет.
    fast = load("codeql.yml")
    assert "pull_request" in fast[True] and "pull_request_target" not in fast[True]
    languages = fast["jobs"]["analyze"]["strategy"]["matrix"]["language"]
    assert "swift" not in languages
    assert {"rust", "javascript-typescript"} <= set(languages)


# ---------------------------------------------------------------- CI, Dependabot и автослияние

import json
import os
import shutil
import subprocess

import pytest

ROOT = WF.parents[1]


def test_dependabot_covers_exactly_the_ecosystems_in_use():
    cfg = yaml.safe_load((ROOT / ".github" / "dependabot.yml").read_text(encoding="utf-8"))
    ecosystems = {u["package-ecosystem"] for u in cfg["updates"]}
    assert ecosystems == {"github-actions", "npm", "cargo", "pip"}
    # Docker, Poetry, uv и т. п. не используются: лишних экосистем быть не должно.
    for banned in ("Dockerfile", "poetry.lock", "uv.lock"):
        assert not list(ROOT.glob(f"**/{banned}")), banned
    by = {u["package-ecosystem"]: u for u in cfg["updates"]}
    assert by["npm"]["directory"] == "/desktop" and (ROOT / "desktop" / "package-lock.json").exists()
    assert by["cargo"]["directory"] == "/desktop/src-tauri" and (ROOT / "desktop" / "src-tauri" / "Cargo.lock").exists()
    for u in cfg["updates"]:
        assert u["open-pull-requests-limit"] <= 5, "число открытых PR ограничено"
        assert u["groups"], "обновления сгруппированы, а не по одному PR на пакет"
        assert any(g.get("applies-to") == "security-updates" for g in u["groups"].values()), "security-обновления сгруппированы отдельно"


def test_tauri_and_crypto_updates_are_grouped_apart_from_automerge_groups():
    cfg = yaml.safe_load((ROOT / ".github" / "dependabot.yml").read_text(encoding="utf-8"))
    by = {u["package-ecosystem"]: u["groups"] for u in cfg["updates"]}
    assert "update-types" not in by["cargo"]["tauri-rust"] and "tauri" in by["cargo"]["tauri-rust"]["patterns"]
    assert "@tauri-apps/*" in by["npm"]["tauri-js"]["patterns"]
    assert "rusqlite" in by["cargo"]["storage-crypto"]["patterns"]
    # группы с обычными minor/patch идут после tauri и криптографии: туда попадает только остальное
    order = list(by["cargo"])
    assert order.index("tauri-rust") < order.index("cargo") and order.index("storage-crypto") < order.index("cargo")


def _policy_step():
    wf = load("dependabot-automerge.yml")
    return next(s for s in wf["jobs"]["automerge"]["steps"] if s.get("id") == "policy")


def _decide(deps, ecosystem="npm_and_yarn"):
    if not (shutil.which("jq") and shutil.which("bash")):
        pytest.skip("нужны bash и jq")
    out = subprocess.run(
        ["bash", "-c", _policy_step()["run"]],
        env={**os.environ, "METADATA": json.dumps(deps), "ECOSYSTEM": ecosystem, "GITHUB_OUTPUT": "/dev/stdout"},
        capture_output=True, text=True, check=True,
    ).stdout
    return "allowed=true" in out


def dep(name, kind, dev=False, eco=None):
    d = {"dependencyName": name, "updateType": f"version-update:semver-{kind}", "dependencyType": "direct:development" if dev else "direct:production"}
    if eco:
        d["packageEcosystem"] = eco
    return d


@pytest.mark.parametrize(
    "deps,eco,allowed",
    [
        # Решение Maksim 2026-12-24 (ADR-112): сливается всё, что прислал Dependabot, после обязательных проверок.
        ([dep("zod", "patch")], "npm_and_yarn", True),
        ([dep("react", "minor")], "npm_and_yarn", True),
        ([dep("serde", "major", eco="cargo")], "cargo", True),
        ([dep("actions/checkout", "major")], "github_actions", True),
        ([dep("tauri", "patch", eco="cargo")], "cargo", True),
        ([dep("@tauri-apps/api", "minor")], "npm_and_yarn", True),
        ([dep("rusqlite", "minor", eco="cargo")], "cargo", True),
        ([dep("rustls", "patch", eco="cargo")], "cargo", True),
        ([dep("a", "patch"), dep("tauri", "major", eco="cargo")], "cargo", True),
        # Без данных об обновлении (не один коммит, чужой коммит, испорченный блок) — только вручную.
        ([], "npm_and_yarn", False),
        ([{"dependencyName": "", "updateType": "version-update:semver-patch"}], "npm_and_yarn", False),
        ([{"dependencyName": "foo"}], "npm_and_yarn", False),
        ([dep("a", "patch"), {"dependencyName": "b", "updateType": "что-то другое"}], "npm_and_yarn", False),
    ],
)
def test_automerge_policy(deps, eco, allowed):
    assert _decide(deps, eco) is allowed


DEPENDABOT_MESSAGE = """deps(npm-dev): bump the npm-dev group

| Package | From | To |
| --- | --- | --- |

---
updated-dependencies:
- dependency-name: vitest
  dependency-version: 4.2.1
  dependency-type: direct:development
  update-type: version-update:semver-patch
  dependency-group: npm-dev
- dependency-name: "@types/react"
  dependency-version: 19.3.0
  dependency-type: direct:development
  update-type: version-update:semver-minor
  dependency-group: npm-dev
...

Signed-off-by: dependabot[bot] <support@github.com>
"""


def _read_metadata(message, tmp_path):
    if not shutil.which("bash"):
        pytest.skip("нужен bash")
    wf = load("dependabot-automerge.yml")
    step = next(s for s in wf["jobs"]["automerge"]["steps"] if s.get("id") == "meta")
    (tmp_path / "message.txt").write_text(message, encoding="utf-8")
    out = tmp_path / "out"
    # Сеть в тесте не нужна: сообщение коммита уже лежит в файле, вызов gh заменён на пустую команду.
    script = re.sub(r'gh api "repos/\$REPO/pulls/\$PR_NUMBER/commits" --jq .* > "\$RUNNER_TEMP/message.txt"', "true", step["run"])
    assert script != step["run"], "шаг читает сообщение коммита через gh api"
    # Ветка из нескольких коммитов или чужой коммит — метаданных нет, автослияние не включается.
    assert 'length == 1 and .[0].author.login == "dependabot[bot]"' in step["run"]
    subprocess.run(["bash", "-c", script], env={**os.environ, "RUNNER_TEMP": str(tmp_path), "GITHUB_OUTPUT": str(out)}, check=True, capture_output=True)
    line = [l for l in out.read_text(encoding="utf-8").splitlines() if l.startswith("updated-dependencies-json=")][-1]
    return json.loads(line.split("=", 1)[1])


def test_automerge_reads_metadata_from_dependabot_commit(tmp_path):
    deps = _read_metadata(DEPENDABOT_MESSAGE, tmp_path)
    assert deps == [
        {"dependencyName": "vitest", "dependencyType": "direct:development", "updateType": "version-update:semver-patch"},
        {"dependencyName": "@types/react", "dependencyType": "direct:development", "updateType": "version-update:semver-minor"},
    ]
    assert _decide(deps) is True
    assert _read_metadata("обычный коммит без метаданных", tmp_path) == []
    assert _decide([]) is False, "без метаданных автослияние не включается"


def test_workflows_use_only_github_actions():
    # Настройки Actions разрешают только действия GitHub: стороннее действие не даёт workflow даже запуститься.
    for f in WF.glob("*.yml"):
        for owner in re.findall(r"uses:\s*([^/\s]+)/", f.read_text(encoding="utf-8")):
            assert owner in {"actions", "github"}, f"{f.name}: {owner}"


def test_automerge_workflow_guards():
    wf = load("dependabot-automerge.yml")
    job = wf["jobs"]["automerge"]
    cond = " ".join(job["if"].split())
    for part in ("dependabot[bot]", "head.repo.full_name == github.repository", "draft == false"):
        assert part in cond
    assert set(wf[True]) == {"pull_request_target"} and "run" not in str(wf[True])
    text = (WF / "dependabot-automerge.yml").read_text(encoding="utf-8")
    assert "pull_request.head" not in text.replace("head.repo.full_name", ""), "ветка и код PR не используются"
    # проверка защиты main и условие включения автослияния
    enable = next(s for s in job["steps"] if s.get("name") == "Enable auto-merge")
    assert "steps.policy.outputs.allowed == 'true'" in enable["if"] and "steps.protection.outputs.required == 'true'" in enable["if"]
    assert "--auto" in enable["run"] and "--admin" not in text, "обход защиты ветки не используется"
    # данные PR передаются через env, а не подставляются в команды
    for step in job["steps"]:
        assert "${{" not in step.get("run", ""), f"{step.get('name')}: выражения в run"


def test_pull_request_target_only_in_automerge_and_never_checks_out_pr_code():
    for f in WF.glob("*.yml"):
        text = f.read_text(encoding="utf-8")
        if f.name != "dependabot-automerge.yml":
            assert "pull_request_target" not in text, f.name


def test_required_checks_always_report_on_pull_requests():
    # Фильтр путей на уровне workflow оставил бы обязательную проверку без статуса: PR нельзя было бы слить.
    for name, gate, expect in (("desktop.yml", "Desktop gate", {"changes", "frontend", "rust", "build"}), ("cloud.yml", "Cloud gate", {"changes", "cloud"})):
        wf = load(name)
        assert "paths" not in (wf[True]["pull_request"] or {}), name
        job = wf["jobs"]["gate"]
        assert job["name"] == gate and job["if"] == "always()"
        assert set(job["needs"]) == expect and expect - {"changes"} <= set(wf["jobs"])
        for other in expect - {"changes"}:
            assert "needs.changes.outputs.relevant == 'true'" in wf["jobs"][other]["if"], f"{name}:{other}"


def test_gate_fails_unless_every_job_succeeded_or_was_skipped():
    if not shutil.which("bash"):
        pytest.skip("нужен bash")
    run = load("desktop.yml")["jobs"]["gate"]["steps"][0]["run"]
    def gate(results):
        return subprocess.run(["bash", "-c", run], env={**os.environ, "RESULTS": results}, capture_output=True, text=True).returncode
    assert gate("success success skipped") == 0 and gate("skipped skipped") == 0
    assert gate("success failure") == 1 and gate("success cancelled") == 1 and gate("success") == 0


def test_ci_checks_cover_lint_lock_tests_and_desktop_build():
    desktop = load("desktop.yml")
    steps = " ".join(s.get("run", "") for j in desktop["jobs"].values() for s in j.get("steps", []))
    for needed in ("cargo fmt", "cargo clippy", "cargo metadata", "--locked", "npm ci", "npm run typecheck", "npm test", "cargo test", "npx tauri build"):
        assert needed in steps, needed
    names = [m["name"] for m in desktop["jobs"]["build"]["strategy"]["matrix"]["include"]]
    assert names == ["Windows x64"], "приложение выпускается только для Windows (ADR-115)"
    # Тесты ядра — на Windows и на Ubuntu (Linux только для разработки и тестов, не выпускается).
    assert desktop["jobs"]["rust"]["strategy"]["matrix"]["os"] == ["ubuntu-24.04", "windows-latest"]


def test_ci_checks_rust_dependencies_with_cargo_deny():
    # Пакет G8 (ADR-060): уязвимости, лицензии и источники зависимостей проверяются в каждом PR.
    steps = load("desktop.yml")["jobs"]["rust"]["steps"]
    deny = [s for s in steps if s.get("name") == "Dependencies (cargo deny)"]
    assert len(deny) == 1
    run = deny[0]["run"]
    # Бинарник из релиза ставится только после сверки SHA-256, проверка — по lock-файлу и без лишних признаков.
    assert re.fullmatch(r"[0-9a-f]{64}", deny[0]["env"]["DENY_SHA256"])
    assert "sha256sum -c" in run and run.index("sha256sum -c") < run.index("tar -xzf")
    assert "--manifest-path src-tauri/Cargo.toml --locked check" in run and "--all-features" not in run
    assert "set -euo pipefail" in run
    config = (WF.parents[1] / "desktop/src-tauri/deny.toml").read_text(encoding="utf-8")
    for needed in ('unknown-registry = "deny"', 'unknown-git = "deny"', 'yanked = "deny"', "ignore = []"):
        assert needed in config, needed


def test_ci_workflows_cancel_stale_runs_and_do_not_publish():
    for f in WF.glob("*.yml"):
        wf = yaml.safe_load(f.read_text(encoding="utf-8"))
        text = f.read_text(encoding="utf-8")
        if "pull_request" in wf[True]:
            assert wf["concurrency"]["cancel-in-progress"] is True, f.name
        # Публикует только release.yml.
        if f.name != "release.yml":
            assert "gh release" not in text and "git/refs" not in text, f"{f.name}: публикация только в release.yml"
    release = load("release.yml")[True]
    assert "pull_request" not in release, "релиз не запускается из PR"


def test_no_beta_channel_workflows():
    # Beta, Preview и ранний доступ удалены (ADR-034): ни один workflow не собирает и не публикует их.
    assert not (WF / "beta.yml").exists()
    for f in WF.glob("*.yml"):
        text = f.read_text(encoding="utf-8")
        assert "--features beta" not in text and "tauri.beta.conf.json" not in text, f.name
        assert "--prerelease" not in text and "SUPABASE_BETA_" not in text, f.name
        assert "environment: beta" not in text, f.name


def test_stable_release_ignores_beta_tags_and_waits_for_approval():
    wf = load("release.yml")
    assert wf[True]["push"]["tags"] == ["v*", "!v*-*"]
    assert wf["jobs"]["publish"]["environment"] == "production"
    for job in ("windows",):
        text = str(wf["jobs"][job])
        assert "--features beta" not in text and "tauri.beta.conf.json" not in text, f"{job}: Stable собирается как Beta"


def test_release_is_only_build_and_installers_published_from_main():
    # ADR-068: релиз ускорен — нет задачи guard, тестов, release-check, проверки установщика и обязательных заметок.
    # Защита «только из main» осталась в задаче publish (она после сборок и ждёт подтверждения).
    wf = load("release.yml")
    jobs = wf["jobs"]
    # Только Windows (ADR-115): сборки macOS в релизе нет.
    assert set(jobs) == {"windows", "publish"}
    assert set(jobs["publish"]["needs"]) == {"windows"}
    assert "macos" not in (WF / "release.yml").read_text(encoding="utf-8").lower()
    for job in ("windows",):
        text = str(jobs[job])
        assert "npm test" not in text and "cargo test" not in text and "release-check" not in text and "needs" not in jobs[job]
    publish = " ".join(s.get("run", "") for s in jobs["publish"]["steps"])
    assert 'git merge-base --is-ancestor "$GITHUB_SHA" origin/main' in publish
    # Заметки не обязательны: свой файл, если он есть, иначе заметки собирает GitHub.
    assert "--notes-file" in publish and "--generate-notes" in publish


def test_release_publish_rejects_commits_outside_main(tmp_path):
    if not shutil.which("bash") or not shutil.which("git"):
        pytest.skip("нужны bash и git")
    steps = load("release.yml")["jobs"]["publish"]["steps"]
    on_main = next(s["run"] for s in steps if s.get("name") == "The commit is on main")
    repo = tmp_path / "repo"
    git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True, text=True).stdout.strip()
    repo.mkdir()
    git("init", "-q", "-b", "main")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "main")
    main_sha = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/main", main_sha)
    git("checkout", "-q", "-b", "feature")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "feature")
    feature_sha = git("rev-parse", "HEAD")

    def run(sha):
        return subprocess.run(["bash", "-c", on_main], cwd=repo, env={**os.environ, "GITHUB_SHA": sha}, capture_output=True, text=True).returncode

    assert run(main_sha) == 0
    assert run(feature_sha) == 1


def _sign_step():
    steps = load("release.yml")["jobs"]["publish"]["steps"]
    return next(s for s in steps if s.get("name") == "Sign the update")


def test_release_signs_updates_when_a_key_is_present(tmp_path):
    # ADR-119: закрытый ключ виден только публикации; несовпавшая пара или забытый секрет останавливают релиз.
    if not shutil.which("bash") or not shutil.which("openssl"):
        pytest.skip("нужны bash и openssl")
    step = _sign_step()
    assert step["env"] == {"UPDATE_SIGNING_KEY": "${{ secrets.UPDATE_SIGNING_KEY }}"}
    assert "UPDATE_SIGNING_KEY" not in str(load("release.yml")["jobs"]["windows"])

    def make_key(name):
        der = tmp_path / name
        subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-outform", "DER", "-out", str(der)], check=True, capture_output=True)
        public = subprocess.run(["openssl", "pkey", "-inform", "DER", "-in", str(der), "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
        return base64.b64encode(der.read_bytes()).decode(), base64.b64encode(public[-32:]).decode(), public

    secret, public, public_der = make_key("one.der")
    other, other_public, _ = make_key("two.der")
    key_file = tmp_path / "desktop/src-tauri/update-key.pub"
    key_file.parent.mkdir(parents=True)
    (tmp_path / "files").mkdir()
    sums = tmp_path / "files/Customers-v1.2.3-Windows-x64-Setup.exe.sha256"
    sums.write_bytes(b"ab" * 32 + b"  Customers-v1.2.3-Windows-x64-Setup.exe\r\n")
    signature = tmp_path / "files/Customers-v1.2.3-Windows-x64-Setup.exe.sha256.sig"

    def run(public_text, key):
        key_file.write_text(f"# пояснение\n{public_text}\n", encoding="utf-8")
        return subprocess.run(["bash", "-c", step["run"]], cwd=tmp_path, env={**os.environ, "UPDATE_SIGNING_KEY": key}, capture_output=True, text=True).returncode

    assert run("", "") == 0 and not signature.exists()
    assert run(public, "") == 1 and not signature.exists()
    assert run(public, other) == 1 and not signature.exists()
    # Замена ключа: в файле старый и новый, подписать можно любым из них.
    assert run(f"{public}\n{other_public}", other) == 0
    assert run(public, secret) == 0
    (tmp_path / "pub.der").write_bytes(public_der)
    (tmp_path / "sig").write_bytes(base64.b64decode(signature.read_text()))
    check = subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER", "-inkey", str(tmp_path / "pub.der"), "-in", str(sums), "-sigfile", str(tmp_path / "sig")], capture_output=True)
    assert check.returncode == 0


def test_release_ships_notices_sbom_and_provenance():
    wf = load("release.yml")
    build = " ".join(s.get("run", "") for s in wf["jobs"]["windows"]["steps"])
    assert "node scripts/licenses.cjs" in build and "THIRD-PARTY-NOTICES.txt dist-installer" in build
    publish = wf["jobs"]["publish"]
    assert publish["permissions"] == {"contents": "write", "actions": "read", "id-token": "write", "attestations": "write"}
    names = [s.get("name") for s in publish["steps"]]
    assert names.index("Sign the update") < names.index("Attest where the files come from") < names.index("Publish release")


def test_ci_runs_core_tests_and_release_check():
    desktop = load("desktop.yml")
    steps = " ".join(s.get("run", "") for j in desktop["jobs"].values() for s in j.get("steps", []))
    assert "cargo test --manifest-path src-tauri/Cargo.toml --locked" in steps and "npm run release:check" in steps
    assert desktop[True]["push"]["branches"] == ["main"]


def test_inactive_accounts_job_is_weekly_and_uses_only_the_cron_secret():
    wf = load("inactive-accounts.yml")
    on = wf[True]
    assert "schedule" in on and "workflow_dispatch" in on
    assert wf["concurrency"]["cancel-in-progress"] is False
    text = (WF / "inactive-accounts.yml").read_text(encoding="utf-8")
    assert "uses:" not in text and "${{ secrets.CRON_SECRET }}" in text
    assert "${{ " not in text.split("run: |")[1]  # в шелл ничего не подставляется напрямую


def test_maintenance_job_is_daily_and_uses_only_the_cron_secret():
    wf = load("maintenance.yml")
    on = wf[True]
    assert "schedule" in on and "workflow_dispatch" in on and "pull_request" not in on
    assert on["schedule"][0]["cron"].endswith("* * *")  # каждый день
    assert wf["concurrency"]["cancel-in-progress"] is False
    text = (WF / "maintenance.yml").read_text(encoding="utf-8")
    assert "uses:" not in text and "${{ secrets.CRON_SECRET }}" in text and "/functions/v1/maintenance" in text
    assert "${{ " not in text.split("run: |")[1]  # в шелл ничего не подставляется напрямую


def test_cloud_backup_is_daily_read_only_and_encrypts_before_storing():
    wf = load("cloud-backup.yml")
    on = wf[True]
    assert "schedule" in on and "workflow_dispatch" in on and "pull_request" not in on
    assert wf["concurrency"]["cancel-in-progress"] is False
    steps = wf["jobs"]["backup"]["steps"]
    names = [s.get("name", "") for s in steps]
    assert names.index("Dump") < names.index("Restore check") < names.index("Encrypt") < names.index("Store")
    store = steps[names.index("Store")]
    assert store["with"]["path"].endswith(".tar.gpg") and store["with"]["retention-days"] == 90
    encrypt = steps[names.index("Encrypt")]["run"]
    assert "--symmetric --cipher-algo AES256" in encrypt and "--passphrase-fd 3" in encrypt
    text = (WF / "cloud-backup.yml").read_text(encoding="utf-8")
    secrets = set(re.findall(r"secrets\.(\w+)", text))
    assert secrets == {"SUPABASE_DB_URL", "BACKUP_PASSPHRASE"}, secrets
    # Пароль шифрования не попадает в командную строку gpg.
    assert "--passphrase \"" not in text and "--passphrase $" not in text



def test_migrations_are_applied_only_manually_after_the_stand_and_approval():
    wf = load("migrate.yml")
    on = wf[True]
    assert list(on) == ["workflow_dispatch"], "миграции рабочего проекта — только ручной запуск"
    assert on["workflow_dispatch"]["inputs"]["action"]["options"] == ["status", "push", "register"]
    assert wf["concurrency"]["cancel-in-progress"] is False
    stand, apply = wf["jobs"]["stand"], wf["jobs"]["apply"]
    assert stand["if"] == "github.ref == 'refs/heads/main'"
    assert "secrets." not in str(stand), "стенд работает без секретов"
    runs = " ".join(s.get("run", "") for s in stand["steps"])
    assert "supabase/tests/stack/up.sh" in runs and "test_migrations.py" in runs
    assert apply["needs"] == "stand" and apply["environment"] == "database"
    assert "supabase/scripts/migrate.sh" in " ".join(s.get("run", "") for s in apply["steps"])


# ---------------------------------------------------------------- лишние проверки не запускаются, секреты ищутся

def _changes_script(name):
    return next(s for s in load(name)["jobs"]["changes"]["steps"] if s.get("id") == "diff")["run"]


def _run_changes(name, files, tmp_path):
    """Прогоняет скрипт задачи changes на временном git-репозитории с указанными изменёнными файлами."""
    if not (shutil.which("bash") and shutil.which("git")):
        pytest.skip("нужны bash и git")
    git = lambda *a: subprocess.run(["git", "-C", str(tmp_path), *a], check=True, capture_output=True, text=True).stdout.strip()
    git("init", "-q")
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base")
    base = git("rev-parse", "HEAD")
    for f in files:
        p = tmp_path / f
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("x", encoding="utf-8")
    git("add", "-A")
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "change")
    out = tmp_path / "out.txt"
    subprocess.run(["bash", "-e", "-o", "pipefail", "-c", _changes_script(name)], cwd=tmp_path, check=True,
                   env={**os.environ, "EVENT": "pull_request", "BASE": base, "GITHUB_OUTPUT": str(out)})
    return dict(line.split("=", 1) for line in out.read_text().split())


@pytest.mark.parametrize(
    "files,relevant,core",
    [
        (["desktop/src/app/App.tsx"], "true", "false"),           # только интерфейс: ядро и сборка Windows не нужны
        (["desktop/package-lock.json"], "true", "false"),
        (["desktop/src-tauri/src/lib.rs"], "true", "true"),
        (["desktop/src-tauri/Cargo.lock"], "true", "true"),
        (["supabase/migrations/1.sql"], "true", "true"),
        ([".github/workflows/desktop.yml"], "true", "true"),
        (["docs/ci.md", "README.md"], "false", "false"),
        (["desktop/src-tauri/README.md"], "false", "false"),      # документация внутри desktop/ ничего не запускает
        (["requirements-dev.txt"], "false", "false"),
    ],
)
def test_desktop_checks_only_what_changed(files, relevant, core, tmp_path):
    assert _run_changes("desktop.yml", files, tmp_path) == {"relevant": relevant, "core": core}


@pytest.mark.parametrize(
    "files,relevant",
    [
        (["supabase/migrations/1.sql"], "true"),
        (["desktop/src/api/web/backend.ts"], "true"),
        (["desktop/package.json"], "true"),          # веб-тесты на стенде зависят от jsdom и vitest (ADR-113)
        (["desktop/package-lock.json"], "true"),
        (["desktop/src/app/App.tsx"], "false"),
        (["docs/ci.md"], "false"),
    ],
)
def test_cloud_runs_for_server_web_layer_and_npm_dependencies(files, relevant, tmp_path):
    assert _run_changes("cloud.yml", files, tmp_path) == {"relevant": relevant}


def test_cloud_push_paths_match_pull_request_filter():
    paths = load("cloud.yml")[True]["push"]["paths"]
    assert {"desktop/package.json", "desktop/package-lock.json"} <= set(paths)


def test_core_jobs_need_core_changes_and_run_in_parallel():
    jobs = load("desktop.yml")["jobs"]
    for name in ("rust", "build"):
        assert "needs.changes.outputs.core == 'true'" in jobs[name]["if"], name
    assert jobs["build"]["needs"] == "changes", "сборка не ждёт тестов: время PR — самая долгая задача"
    assert "core" in jobs["changes"]["outputs"]


@pytest.mark.parametrize(
    "files,relevant",
    [
        (["desktop/src/app/App.tsx"], "true"),
        (["desktop/src-tauri/src/lib.rs"], "true"),
        (["desktop/src/lib/x.test.ts"], "false"),
        (["desktop/src/golden/__snapshots__/a.snap"], "false"),
        (["docs/E2E.md"], "false"),
    ],
)
def test_e2e_runs_only_when_the_built_app_changes(files, relevant, tmp_path):
    assert _run_changes("e2e.yml", files, tmp_path) == {"relevant": relevant}


def test_e2e_live_run_is_weekly():
    cron = load("e2e.yml")[True]["schedule"][0]["cron"]
    assert cron.split()[4] != "*", "проверки с настоящей сетью раз в неделю, а не каждую ночь"


def test_codeql_analyzes_every_language_on_every_pr():
    # Правило «Code scanning» в ruleset main ждёт результатов CodeQL для коммита: пропуск языка блокирует слияние.
    wf = load("codeql.yml")
    assert "paths" not in (wf[True]["pull_request"] or {}) and "paths-ignore" not in (wf[True]["pull_request"] or {})
    for s in wf["jobs"]["analyze"]["steps"]:
        if "codeql-action" in s.get("uses", ""):
            assert "if" not in s, "анализ не пропускается"


def test_secret_scan_covers_pr_commits_and_full_history():
    wf = load("secret-scan.yml")
    assert {"pull_request", "push", "schedule"} <= set(wf[True]) and "pull_request_target" not in wf[True]
    assert "paths" not in (wf[True]["pull_request"] or {}), "обязательная проверка всегда получает статус"
    job = wf["jobs"]["gitleaks"]
    assert job["name"] == "Secret scan" and "permissions" not in job
    checkout = next(s for s in job["steps"] if "actions/checkout" in s.get("uses", ""))
    assert checkout["with"]["fetch-depth"] == 0, "нужна вся история"
    assert re.fullmatch(r"v\d+\.\d+\.\d+", job["env"]["GITLEAKS_VERSION"]), "версия закреплена"
    text = (WF / "secret-scan.yml").read_text(encoding="utf-8")
    assert "go install \"github.com/zricethezav/gitleaks/v8@${GITLEAKS_VERSION}\"" in text
    assert "--all" in text and "$BASE..$HEAD" in text and "--redact" in text and "--exit-code 1" in text
    assert "secrets." not in text
    # исключения в PR — из базовой ветки, иначе PR мог бы разрешить себе утёкший секрет
    assert 'git show "$BASE:.gitleaks.toml"' in text and "--config .gitleaks.toml" not in text
    uses = [s["uses"] for s in job["steps"] if "uses" in s]
    assert all(u.startswith("actions/") for u in uses), "сторонних actions нет"


def test_gitleaks_config_extends_defaults_and_allows_only_test_values():
    cfg = (ROOT / ".gitleaks.toml").read_text(encoding="utf-8")
    assert "useDefault = true" in cfg
    assert "paths" not in cfg, "исключаются конкретные тестовые значения, а не целые файлы"


def test_dependabot_waits_before_offering_fresh_releases():
    cfg = yaml.safe_load((ROOT / ".github" / "dependabot.yml").read_text(encoding="utf-8"))
    for u in cfg["updates"]:
        c = u["cooldown"]
        if u["package-ecosystem"] == "github-actions":
            # Dependabot не поддерживает semver-*-days для Actions: только общая задержка.
            assert set(c) == {"default-days"} and c["default-days"] >= 7
            continue
        assert c["semver-patch-days"] >= 3 and c["semver-minor-days"] >= 7 and c["semver-major-days"] >= 14, u["package-ecosystem"]
        assert u["schedule"]["interval"] in {"weekly", "monthly"}


def test_crash_triage_reads_untrusted_text_only_from_event_json():
    wf = load("crash-triage.yml")
    assert set(wf[True]) == {"issues"} and wf[True]["issues"]["types"] == ["opened", "reopened"]
    job = wf["jobs"]["triage"]
    assert job["permissions"] == {"contents": "read", "issues": "write"}
    # Очередь GitHub выбрасывает ожидающие запуски: каждое событие должно обработаться.
    assert "concurrency" not in wf and "concurrency" not in job
    text = (WF / "crash-triage.yml").read_text(encoding="utf-8")
    for run in (s.get("run", "") for s in job["steps"]):
        assert "github.event" not in run, "текст обращения не подставляется в оболочку"
    assert "secrets." not in text
