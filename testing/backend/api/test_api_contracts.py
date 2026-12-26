"""Phase 3 Stage 5 (P3.5) real HTTP API contract integration tests for lc-server.

Uses pure Python stdlib (unittest, urllib, subprocess) with zero external dependencies.
Spawns the compiled `rust_daemon/target/debug/lc-server` binary on a free ephemeral
loopback port with isolated temporary storage directories.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER_BINARY = REPO_ROOT / "rust_daemon" / "target" / "debug" / "lc-server"
ADMIN_USER = "admin"
ADMIN_PASSWORD = "TestAdminPass#123"
BOB_USER = "bob"
BOB_PASSWORD = "TestBobPass#456"
JWT_SECRET = "test-jwt-secret-for-p3-5-contract-suite"


def _find_free_port() -> int:
    """Allocates and returns an available ephemeral loopback TCP port."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class ApiContractsTestCase(unittest.TestCase):
    """End-to-end HTTP contract tests against a live `lc-server` process."""

    def setUp(self) -> None:
        """Creates isolated temp directories and starts `lc-server`."""
        if not SERVER_BINARY.exists():
            self.skipTest(
                f"lc-server binary not found at {SERVER_BINARY}; "
                "build it with `cargo build --manifest-path rust_daemon/Cargo.toml --bin lc-server`"
            )

        self.tmpdir = Path(tempfile.mkdtemp(prefix="lc_api_contracts_"))
        self.memory_dir = self.tmpdir / "memory"
        self.audit_path = self.tmpdir / "audit" / "audit.jsonl"
        self.auth_dir = self.tmpdir / "auth"
        self.port = _find_free_port()
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen[str] | None = None

        self._start_server()

    def tearDown(self) -> None:
        """Terminates `lc-server` and removes temporary directories."""
        self._stop_server()
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _build_env(self) -> dict[str, str]:
        """Builds the isolated environment for the spawned `lc-server`."""
        env = os.environ.copy()
        env.update(
            {
                "LC_PORT": str(self.port),
                "LC_JWT_SECRET": JWT_SECRET,
                "LC_DEV_AUTH": "0",
                "LC_ADMIN_USER": ADMIN_USER,
                "LC_ADMIN_PASSWORD": ADMIN_PASSWORD,
                "LC_DRY_RUN": "1",
                "LOCALCODEX_MEMORY_DIR": str(self.memory_dir),
                "LOCALCODEX_AUDIT_PATH": str(self.audit_path),
                "LOCALCODEX_AUTH_DIR": str(self.auth_dir),
            }
        )
        return env

    def _start_server(self) -> None:
        """Spawns `lc-server` and waits until `/api/health` responds."""
        self.proc = subprocess.Popen(
            [str(SERVER_BINARY)],
            cwd=str(REPO_ROOT),
            env=self._build_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.monotonic() + 10.0
        last_error: Exception | None = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                stdout, stderr = self.proc.communicate(timeout=2)
                self.fail(
                    f"lc-server exited early with code {self.proc.returncode}\n"
                    f"stdout: {stdout}\nstderr: {stderr}"
                )
            try:
                status, payload = self._request("GET", "/api/health")
                if status == 200 and payload.get("status") == "ok":
                    return
            except Exception as exc:  # noqa: BLE001 - retry loop during startup
                last_error = exc
            time.sleep(0.1)

        self._stop_server()
        self.fail(f"lc-server did not become healthy at {self.base_url}: {last_error}")

    def _stop_server(self) -> None:
        """Gracefully terminates the running `lc-server` child process."""
        if self.proc is None:
            return
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stderr:
            self.proc.stderr.close()
        self.proc = None

    def _request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        token: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """Executes an HTTP request against the local daemon and parses JSON."""
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"

        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8")
            parsed = json.loads(raw) if raw else {}
            return err.code, parsed

    def test_auth_rbac_revocation_and_audit_persistence(self) -> None:
        """Verifies health, auth hardening, RBAC binding, revocation, and audit restart persistence."""
        # 1. Health check reports zero egress, password-enforced auth, and persisted audit.
        status, health = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(health.get("external_calls"), 0)
        self.assertIs(health.get("dev_auth"), False)
        self.assertIs(health.get("audit_persisted"), True)

        # 2. Wrong password and passwordless login both return 401.
        status, _ = self._request(
            "POST",
            "/api/auth/login",
            body={"username": ADMIN_USER, "password": "wrong-password"},
        )
        self.assertEqual(status, 401)

        status, _ = self._request(
            "POST",
            "/api/auth/login",
            body={"username": ADMIN_USER, "role": "admin"},
        )
        self.assertEqual(status, 401)

        # 3. Valid admin login returns 200 with token and server-bound role "admin".
        status, admin_login = self._request(
            "POST",
            "/api/auth/login",
            body={"username": ADMIN_USER, "password": ADMIN_PASSWORD},
        )
        self.assertEqual(status, 200)
        admin_token = admin_login.get("token")
        self.assertTrue(isinstance(admin_token, str) and len(admin_token) > 10)
        self.assertEqual(admin_login.get("role"), "admin")

        # 4. GET /api/auth/me returns 200 with username == "admin".
        status, me = self._request("GET", "/api/auth/me", token=admin_token)
        self.assertEqual(status, 200)
        self.assertEqual(me.get("username"), ADMIN_USER)
        self.assertEqual(me.get("role"), "admin")

        # 5. Admin creates bob (engineer); caller-supplied role "admin" on login is ignored.
        status, created = self._request(
            "POST",
            "/api/auth/users",
            body={"username": BOB_USER, "password": BOB_PASSWORD, "role": "engineer"},
            token=admin_token,
        )
        self.assertEqual(status, 201)
        self.assertEqual(created.get("username"), BOB_USER)
        self.assertEqual(created.get("role"), "engineer")

        status, bob_login = self._request(
            "POST",
            "/api/auth/login",
            body={"username": BOB_USER, "password": BOB_PASSWORD, "role": "admin"},
        )
        self.assertEqual(status, 200)
        bob_token = bob_login.get("token")
        self.assertTrue(isinstance(bob_token, str) and len(bob_token) > 10)
        self.assertEqual(bob_login.get("role"), "engineer")

        # 6. Logout revokes bob's token; subsequent /api/auth/me returns 401.
        status, logout_resp = self._request("POST", "/api/auth/logout", token=bob_token)
        self.assertEqual(status, 200)
        self.assertIs(logout_resp.get("ok"), True)

        status, _ = self._request("GET", "/api/auth/me", token=bob_token)
        self.assertEqual(status, 401)

        # 7. Audit events are valid and persist across daemon restart.
        status, audit_before = self._request("GET", "/api/audit/events", token=admin_token)
        self.assertEqual(status, 200)
        self.assertIs(audit_before.get("valid"), True)
        count_before = audit_before.get("count", 0)
        self.assertGreaterEqual(count_before, 4)
        self.assertTrue(self.audit_path.exists())

        # Restart lc-server on the exact same storage paths and verify persistence.
        self._stop_server()
        self.port = _find_free_port()
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._start_server()

        status, admin_relogin = self._request(
            "POST",
            "/api/auth/login",
            body={"username": ADMIN_USER, "password": ADMIN_PASSWORD},
        )
        self.assertEqual(status, 200)
        admin_token_after = admin_relogin.get("token")
        self.assertTrue(isinstance(admin_token_after, str) and len(admin_token_after) > 10)

        status, audit_after = self._request(
            "GET", "/api/audit/events", token=admin_token_after
        )
        self.assertEqual(status, 200)
        self.assertIs(audit_after.get("valid"), True)
        self.assertGreaterEqual(audit_after.get("count", 0), count_before + 1)

        before_hashes = [e.get("event_hash") for e in audit_before.get("events", [])]
        after_hashes = [e.get("event_hash") for e in audit_after.get("events", [])]
        self.assertTrue(all(isinstance(h, str) and len(h) == 64 for h in before_hashes))
        self.assertEqual(after_hashes[: len(before_hashes)], before_hashes)


if __name__ == "__main__":
    unittest.main()
