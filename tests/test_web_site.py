"""Подготовка веб-версии к хостингу (ADR-110, W5): config.json и заголовки безопасности для dist-web."""

import base64
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "desktop" / "scripts" / "web-site-files.mjs"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="нужен Node.js")


def run(tmp_path: Path, url: str, key: str) -> subprocess.CompletedProcess:
    (tmp_path / "index.html").write_text("<!doctype html>")
    return subprocess.run([NODE, str(SCRIPT), str(tmp_path)], capture_output=True, text=True,
                          env={"PATH": "/usr/bin:/bin", "WEB_BACKEND_URL": url, "WEB_ANON_KEY": key})


def fake_jwt(role: str) -> str:
    part = base64.urlsafe_b64encode(json.dumps({"role": role}).encode()).decode().rstrip("=")
    return f"x.{part}.y"


def test_config_and_strict_headers(tmp_path):
    r = run(tmp_path, "https://abc.supabase.co/", "sb_publishable_test")
    assert r.returncode == 0, r.stderr
    assert json.loads((tmp_path / "config.json").read_text()) == {"url": "https://abc.supabase.co", "anonKey": "sb_publishable_test"}
    headers = (tmp_path / "_headers").read_text()
    csp = next(line for line in headers.splitlines() if "Content-Security-Policy" in line)
    for rule in ("default-src 'self'", "script-src 'self';", "connect-src 'self' https://abc.supabase.co",
                 "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"):
        assert rule in csp
    assert "unsafe-eval" not in csp and "*" not in csp.replace("/*", "")
    assert "X-Frame-Options: DENY" in headers and "Referrer-Policy: no-referrer" in headers
    assert "/config.json\n  Cache-Control: no-cache" in headers


@pytest.mark.parametrize("url,key", [
    ("http://abc.supabase.co", "sb_publishable_test"),          # без https
    ("https://user:pw@abc.supabase.co", "sb_publishable_test"),  # логин в адресе
    ("https://abc.supabase.co", ""),                             # нет ключа
    ("https://abc.supabase.co", "_".join(["sb", "secret", "abcdef"])),  # секретный ключ
    ("https://abc.supabase.co", fake_jwt("_".join(["service", "role"]))),  # JWT серверной роли
])
def test_refuses_unsafe_backend(tmp_path, url, key):
    r = run(tmp_path, url, key)
    assert r.returncode == 1
    assert not (tmp_path / "config.json").exists()


def test_localhost_http_allowed_for_development(tmp_path):
    assert run(tmp_path, "http://127.0.0.1:54321", fake_jwt("anon")).returncode == 0
