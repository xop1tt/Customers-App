#!/usr/bin/env python3
"""Робот сортировки отчётов о сбоях (ADR-107, workflow `crash-triage.yml`).

Приложение ставит в начало обращения метку `<!-- customers-crash: <отпечаток> -->` (desktop/src-tauri/src/reports.rs).
Робот:
  * помечает обращение ярлыками `crash-report` и `crash:<отпечаток>`;
  * считает разных авторов с тем же отпечатком: повторные отчёты одного человека порог не двигают;
  * когда разных авторов набирается `CRASH_THRESHOLD` (по умолчанию 3), открывает одно обращение-задачу
    `crash-tracking` со сводкой и закрывает отчёты ссылкой на него;
  * следующие отчёты с тем же отпечатком добавляет комментарием в задачу и закрывает как дубликаты;
    если задача уже закрыта (исправлено), открывает её снова: сбой вернулся.

Текст обращений пишут посторонние люди: он только читается из JSON события, в оболочку не попадает,
а в сводку идёт после повторной очистки от почты, токенов и ключей. Скрипт без зависимостей, на стандартной библиотеке.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from typing import Any, Protocol

MARKER = re.compile(r"<!--\s*customers-crash:\s*([0-9a-f]{12})\s*-->")
KIND = re.compile(r"Отпечаток сбоя: [0-9a-f]{12} \(([^()\n]{1,40})\)")
# Виды сбоя, которые пишет приложение (reports::kind_of). Остальное — текст постороннего человека, в сводку не идёт.
KINDS = {"Вылет", "Зависание", "Сбой ресурсов"}
VERSION = re.compile(r"^Customers ([0-9][\w.+-]{0,30}), (macos|windows|linux) (\w{1,16})$", re.M)
REPORT, TRACKING = "crash-report", "crash-tracking"
DEFAULT_THRESHOLD = 3
STACK_LINES = 40

SECRETS = [
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "<почта>"),
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 <скрыто>"),
    (re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{10,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b"), "<ключ>"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"), "<токен>"),
    (re.compile(r"(?i)\b(password|passwd|pwd|пароль|token|secret|api[_-]?key|access[_-]?key|authorization)([\"']?\s*[:=]\s*)[\"']?[^\s\"',;}]+"), r"\1\2<скрыто>"),
    (re.compile(r"(https?://[^\s?#]+)[?#]\S*"), r"\1?…"),
    (re.compile(r"@(?=[A-Za-z0-9-])"), "@​"),  # не упоминать людей из сводки
]


# Телефоны: те же правила, что в приложении (reports::redact_phones), общие примеры для тестов —
# desktop/src-tauri/tests/fixtures/report_phones.json. Даты, версии, адреса памяти, хеши и UUID остаются.
PHONE = re.compile(
    r"(?P<keep>"
    r"\b(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)?\b"
    r"|\b20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-_]?(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\b"
    r"|\b0x[0-9a-fA-F]+\b"
    r"|\b[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\b"
    r"|(?:Отпечаток сбоя|customers-crash): [0-9a-f]{12}\b"
    r")|(?P<hex>\bh?[0-9a-fA-F]{16,}\b)"
    r"|(?:\+[^\S\r\n]?)?\(?\d(?:(?:[^\S\r\n]|[().\-\u2010-\u2015\u2212]){0,4}\d){6,}"
)
LOCAL_PHONE = re.compile(r"(?:^|\D)\d{3}[-\u2010-\u2015\s]\d\d[-\u2010-\u2015\s]\d\d(?:\D|$)")


def looks_like_phone(s: str) -> bool:
    if s.startswith("+"):
        return True
    if all(c.isdecimal() or c == "." for c in s) and "0" in s.split("."):
        return False  # версия или дробь
    return sum(c.isdecimal() for c in s) >= 10 or (len(s) >= 11 and "." not in s) or bool(LOCAL_PHONE.search(s))


def hide_phone(m: re.Match[str]) -> str:
    s = m[0]
    if m["keep"]:
        return s
    phone = not re.search(r"[A-Za-z]", s) if m["hex"] else looks_like_phone(s)
    return "<телефон>" if phone else s


def redact(text: str) -> str:
    for pattern, repl in SECRETS:
        text = pattern.sub(repl, text)
    return PHONE.sub(hide_phone, text)


def fingerprint_of(body: str | None) -> str | None:
    m = MARKER.search(body or "")
    return m.group(1) if m else None


def kind_of(body: str | None) -> str:
    m = KIND.search(body or "")
    kind = m.group(1).strip() if m else ""
    return kind if kind in KINDS else "Сбой"


def version_of(body: str | None) -> str:
    m = VERSION.search(body or "")
    return f"{m.group(1)}, {m.group(2)} {m.group(3)}" if m else "версия не указана"


def stack_of(body: str | None) -> str:
    """Начало отчёта после метки: версия, исключение и верхние кадры стека, без секретов, не длиннее STACK_LINES строк."""
    text = MARKER.sub("", body or "").strip()
    lines = [l for l in text.splitlines()][:STACK_LINES]
    return redact("\n".join(lines)).replace("```", "'''")


class Api(Protocol):
    def request(self, method: str, path: str, body: dict | None = None) -> Any: ...


class GitHub:
    def __init__(self, repo: str, token: str, base: str = "https://api.github.com"):
        self.repo, self.token, self.base = repo, token, base

    def request(self, method: str, path: str, body: dict | None = None) -> Any:
        url = f"{self.base}/repos/{self.repo}{path}"
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "customers-crash-triage",
        })
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            if e.code == 422 and method == "POST" and path == "/labels":
                return None  # ярлык уже есть
            raise


def ensure_label(api: Api, name: str, color: str, description: str) -> None:
    api.request("POST", "/labels", {"name": name, "color": color, "description": description})


def issues_with_label(api: Api, label: str) -> list[dict]:
    out: list[dict] = []
    page = 1
    while True:
        batch = api.request("GET", f"/issues?labels={label}&state=all&per_page=100&page={page}") or []
        out.extend(i for i in batch if "pull_request" not in i)
        if len(batch) < 100:
            return out
        page += 1


def labels_of(issue: dict) -> set[str]:
    return {l["name"] if isinstance(l, dict) else str(l) for l in issue.get("labels", [])}


def comment(api: Api, number: int, text: str) -> None:
    api.request("POST", f"/issues/{number}/comments", {"body": text})


def close(api: Api, number: int) -> None:
    api.request("PATCH", f"/issues/{number}", {"state": "closed", "state_reason": "not_planned"})


def tracking_body(fp: str, kind: str, reports: list[dict]) -> str:
    first = min(reports, key=lambda i: i["number"])
    rows = "\n".join(f"- #{i['number']}: {version_of(i.get('body'))}" for i in sorted(reports, key=lambda i: i["number"]))
    return (
        f"Робот сортировки собрал {len(reports)} отчётов об одном и том же сбое "
        f"от {len({i['user']['login'] for i in reports})} разных людей.\n\n"
        f"**Отпечаток:** `{fp}`  \n**Вид:** {kind}\n\n### Отчёты\n{rows}\n\n"
        f"### Первый отчёт (#{first['number']}), очищенный от личных данных\n```\n{stack_of(first.get('body'))}\n```\n\n"
        "Новые отчёты с этим отпечатком будут добавляться сюда комментариями. "
        "Если закрыть задачу, а сбой повторится, робот откроет её снова."
    )


def triage(api: Api, event: dict, threshold: int = DEFAULT_THRESHOLD) -> str:
    """Обрабатывает событие `issues` (opened/reopened). Возвращает короткое описание сделанного."""
    issue = event.get("issue") or {}
    if event.get("action") not in ("opened", "reopened") or "pull_request" in issue:
        return "пропуск: не новое обращение"
    if issue.get("user", {}).get("type") == "Bot" or TRACKING in labels_of(issue):
        return "пропуск: обращение робота"
    fp = fingerprint_of(issue.get("body"))
    if not fp:
        return "пропуск: нет отпечатка"
    number, kind, label = issue["number"], kind_of(issue.get("body")), f"crash:{fp}"
    ensure_label(api, REPORT, "d73a4a", "Отчёт о сбое из приложения")
    ensure_label(api, TRACKING, "b60205", "Задача по повторяющемуся сбою")
    ensure_label(api, label, "ededed", f"Отпечаток сбоя {fp}")
    api.request("POST", f"/issues/{number}/labels", {"labels": [REPORT, label]})

    related = issues_with_label(api, label)
    tracking = sorted((i for i in related if TRACKING in labels_of(i)), key=lambda i: i["number"])
    reports = [i for i in related if TRACKING not in labels_of(i)]
    if not any(i["number"] == number for i in reports):
        reports.append({**issue, "labels": [{"name": REPORT}, {"name": label}]})
    people = {i["user"]["login"] for i in reports}

    if tracking:
        t = tracking[0]
        if t.get("state") == "closed":
            api.request("PATCH", f"/issues/{t['number']}", {"state": "open"})
            comment(api, t["number"], f"Сбой повторился после закрытия: #{number} ({version_of(issue.get('body'))}). Задача открыта снова.")
        else:
            comment(api, t["number"], f"Ещё один отчёт: #{number} ({version_of(issue.get('body'))}). Всего отчётов: {len(reports)}, людей: {len(people)}.")
        comment(api, number, f"Спасибо за отчёт! Этот сбой уже разбирается в #{t['number']}, следите за ним там.")
        close(api, number)
        return f"дубликат задачи #{t['number']}"

    if len(people) >= threshold:
        created = api.request("POST", "/issues", {
            "title": f"Сбой {fp}: {kind} ({len(reports)} отчётов)",
            "body": tracking_body(fp, kind, reports),
            "labels": ["bug", TRACKING, label],
        })
        t = created["number"]
        # Запуски идут без общей очереди (очередь GitHub выбрасывает ожидающие события), поэтому два отчёта
        # в одну секунду могут открыть две задачи. Остаётся старшая, лишняя закрывается ссылкой на неё.
        tracks = sorted(i["number"] for i in issues_with_label(api, label) if TRACKING in labels_of(i))
        if tracks and tracks[0] != t:
            comment(api, t, f"Задача уже открыта: #{tracks[0]}.")
            close(api, t)
            t = tracks[0]
        for r in reports:
            if r.get("state", "open") == "open":
                comment(api, r["number"], f"Спасибо! Похожие сбои набрались у нескольких человек, исправление идёт в #{t}.")
                close(api, r["number"])
        return f"открыта задача #{t}"

    if event["action"] == "opened":
        comment(api, number, f"Спасибо за отчёт! Он учтён по отпечатку `{fp}`. Похожих отчётов от разных людей: {len(people)} из {threshold}; "
                             "когда их наберётся достаточно, откроется задача на исправление.")
    return f"учтён: {len(people)} из {threshold}"


def main() -> int:
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
        event = json.load(f)
    threshold = int(os.environ.get("CRASH_THRESHOLD") or DEFAULT_THRESHOLD)
    api = GitHub(os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_TOKEN"])
    print(triage(api, event, max(1, threshold)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
