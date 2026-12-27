"""Робот сортировки отчётов о сбоях (.github/scripts/crash_triage.py, ADR-107) на поддельном API GitHub."""
import importlib.util
import json
import re
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / ".github" / "scripts" / "crash_triage.py"
spec = importlib.util.spec_from_file_location("crash_triage", SCRIPT)
ct = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ct)

PHONES = SCRIPT.parents[2] / "desktop" / "src-tauri" / "tests" / "fixtures" / "report_phones.json"
FP = "0123456789ab"


def body(fp=FP, version="1.2.3", extra=""):
    return (f"<!-- customers-crash: {fp} -->\nCustomers {version}, macos aarch64\nОтпечаток сбоя: {fp} (Вылет)\n\n"
            f"Исключение: EXC_BAD_ACCESS, SIGSEGV\n0  customers  store::open\n{extra}")


class FakeGitHub:
    """Хранит обращения, ярлыки и комментарии; отвечает на те запросы, которые делает робот."""

    def __init__(self):
        self.issues: dict[int, dict] = {}
        self.comments: dict[int, list[str]] = {}
        self.labels: set[str] = set()
        self.next = 1

    def add(self, login, text, state="open", labels=(), bot=False):
        n = self.next
        self.next += 1
        self.issues[n] = {"number": n, "body": text, "state": state, "user": {"login": login, "type": "Bot" if bot else "User"},
                          "labels": [{"name": l} for l in labels]}
        return self.issues[n]

    def request(self, method, path, body=None):
        if method == "POST" and path == "/labels":
            self.labels.add(body["name"])
            return None
        if m := re.fullmatch(r"/issues/(\d+)/labels", path):
            i = self.issues[int(m[1])]
            have = {l["name"] for l in i["labels"]}
            i["labels"] += [{"name": l} for l in body["labels"] if l not in have]
            return i["labels"]
        if method == "GET" and path.startswith("/issues?"):
            label = re.search(r"labels=([^&]+)", path)[1]
            page = int(re.search(r"[?&]page=(\d+)", path)[1])
            found = [i for i in self.issues.values() if label in {l["name"] for l in i["labels"]}]
            return found[(page - 1) * 100: page * 100]
        if m := re.fullmatch(r"/issues/(\d+)/comments", path):
            self.comments.setdefault(int(m[1]), []).append(body["body"])
            return {}
        if method == "PATCH" and (m := re.fullmatch(r"/issues/(\d+)", path)):
            self.issues[int(m[1])]["state"] = body["state"]
            return self.issues[int(m[1])]
        if method == "POST" and path == "/issues":
            i = self.add("github-actions[bot]", body["body"], labels=body["labels"], bot=True)
            i["title"] = body["title"]
            return i
        raise AssertionError(f"неожиданный запрос {method} {path}")

    def tracking(self):
        return [i for i in self.issues.values() if "crash-tracking" in {l["name"] for l in i["labels"]}]


def report(gh, login, text=None, action="opened", threshold=3):
    issue = gh.add(login, text if text is not None else body())
    return issue, ct.triage(gh, {"action": action, "issue": issue}, threshold)


def test_fingerprint_marker_is_strict():
    assert ct.fingerprint_of(body()) == FP
    assert ct.fingerprint_of("<!-- customers-crash: XYZ -->") is None
    assert ct.fingerprint_of("<!-- customers-crash: 0123456789abcdef -->") is None
    assert ct.fingerprint_of(None) is None


def test_issue_without_fingerprint_is_ignored():
    gh = FakeGitHub()
    _, result = report(gh, "anna", "Кнопка не нажимается")
    assert "нет отпечатка" in result and not gh.comments and not gh.labels


def test_reports_are_labelled_and_counted_until_threshold():
    gh = FakeGitHub()
    first, result = report(gh, "anna")
    assert {l["name"] for l in first["labels"]} == {"crash-report", f"crash:{FP}"}
    assert result == "учтён: 1 из 3" and "1 из 3" in gh.comments[first["number"]][0]
    assert not gh.tracking()


def test_same_person_does_not_move_the_threshold():
    gh = FakeGitHub()
    for _ in range(4):
        _, result = report(gh, "anna")
    assert result == "учтён: 1 из 3" and not gh.tracking()


def test_threshold_of_distinct_people_opens_one_tracking_issue_and_closes_reports():
    gh = FakeGitHub()
    report(gh, "anna")
    report(gh, "boris", body(version="1.2.4"))
    _, result = report(gh, "vera")
    [t] = gh.tracking()
    assert result == f"открыта задача #{t['number']}"
    assert t["title"] == f"Сбой {FP}: Вылет (3 отчётов)"
    assert "1.2.3, macos aarch64" in t["body"] and "1.2.4, macos aarch64" in t["body"] and "store::open" in t["body"]
    assert {l["name"] for l in t["labels"]} == {"bug", "crash-tracking", f"crash:{FP}"}
    reports = [i for i in gh.issues.values() if i is not t]
    assert all(i["state"] == "closed" for i in reports)
    assert all(f"#{t['number']}" in gh.comments[i["number"]][-1] for i in reports)


def test_later_reports_go_to_tracking_issue_without_new_one():
    gh = FakeGitHub()
    for who in ("anna", "boris", "vera"):
        report(gh, who)
    [t] = gh.tracking()
    late, result = report(gh, "gleb")
    assert result == f"дубликат задачи #{t['number']}" and len(gh.tracking()) == 1
    assert late["state"] == "closed" and f"#{late['number']}" in gh.comments[t["number"]][-1]


def test_closed_tracking_issue_is_reopened_on_regression():
    gh = FakeGitHub()
    for who in ("anna", "boris", "vera"):
        report(gh, who)
    [t] = gh.tracking()
    t["state"] = "closed"
    report(gh, "gleb", body(version="1.3.0"))
    assert t["state"] == "open" and "повторился" in gh.comments[t["number"]][-1] and "1.3.0" in gh.comments[t["number"]][-1]


def test_different_fingerprints_are_separate():
    gh = FakeGitHub()
    report(gh, "anna")
    report(gh, "boris", body(fp="ffffffffffff"))
    _, result = report(gh, "vera")
    assert result == "учтён: 2 из 3" and not gh.tracking()


def test_bot_issues_and_tracking_issues_are_skipped():
    gh = FakeGitHub()
    bot = gh.add("github-actions[bot]", body(), bot=True)
    assert "робота" in ct.triage(gh, {"action": "opened", "issue": bot})
    tr = gh.add("maksim", body(), labels=["crash-tracking"])
    assert "робота" in ct.triage(gh, {"action": "opened", "issue": tr})
    assert "не новое" in ct.triage(gh, {"action": "edited", "issue": tr})


@pytest.mark.parametrize("leak", [
    "anna.k@example.ru", "Bearer abcdefghijklmnop", "ghp_" + "A" * 30, ".".join(["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJl" + "c2ln"]),
    "pass" + "word=hunter2x", "+7 (900) 123-45-67", "9001234567", "https://x.io/a?token=zzz123",
])
def test_tracking_summary_has_no_secrets_or_mentions(leak):
    gh = FakeGitHub()
    for who in ("anna", "boris", "vera"):
        report(gh, who, body(extra=f"журнал: {leak} @maksim"))
    [t] = gh.tracking()
    secret = leak.split("=")[-1] if "=" in leak else leak
    assert secret not in t["body"]
    assert "@maksim" not in t["body"]


def test_phone_rules_match_the_app():
    """Примеры общие с тестом ядра `reports::phones_are_redacted_and_debug_numbers_stay`."""
    cases = json.loads(PHONES.read_text(encoding="utf-8"))
    for phone in cases["redacted"]:
        assert ct.redact(phone) == "<телефон>", phone
        for around in cases["around"]:
            assert ct.redact(around.replace("{}", phone)) == around.replace("{}", "<телефон>")
    for text in cases["kept"]:
        assert ct.redact(text) == text


def test_summary_cannot_break_out_of_code_block():
    gh = FakeGitHub()
    for who in ("anna", "boris", "vera"):
        report(gh, who, body(extra="```\n# Заголовок\n```"))
    [t] = gh.tracking()
    assert t["body"].count("```") == 2


def test_threshold_from_environment_is_respected():
    gh = FakeGitHub()
    _, result = report(gh, "anna", threshold=1)
    assert result.startswith("открыта задача")


def test_foreign_kind_is_not_published():
    gh = FakeGitHub()
    for who in ("anna", "boris", "vera"):
        report(gh, who, body().replace("(Вылет)", "(@victim)"))
    [t] = gh.tracking()
    assert "@victim" not in t["body"] and "@victim" not in t["title"] and "Сбой" in t["title"]


def test_parallel_runs_leave_one_tracking_issue():
    gh = FakeGitHub()
    report(gh, "anna")
    report(gh, "boris")
    # Другой запуск успел открыть задачу, пока этот считал отчёты.
    original = gh.request

    def racing(method, path, body=None):
        # Чужая задача появляется сразу после того, как этот запуск её не нашёл и пошёл создавать свою.
        if method == "POST" and path == "/issues" and not gh.tracking():
            gh.add("github-actions[bot]", "раньше", labels=["bug", "crash-tracking", f"crash:{FP}"], bot=True)
        return original(method, path, body)

    gh.request = racing
    _, result = report(gh, "vera")
    open_tracks = [t for t in gh.tracking() if t["state"] == "open"]
    assert len(gh.tracking()) == 2 and len(open_tracks) == 1
    assert open_tracks[0]["body"] == "раньше" and result.endswith(f"#{open_tracks[0]['number']}")
