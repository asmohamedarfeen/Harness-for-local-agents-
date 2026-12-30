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
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER_BINARY = (
    REPO_ROOT
    / "rust_daemon"
    / "target"
    / "debug"
    / ("lc-server.exe" if sys.platform == "win32" else "lc-server")
)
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

    def _login(self, username: str, password: str) -> str:
        status, payload = self._request(
            "POST",
            "/api/auth/login",
            body={"username": username, "password": password},
        )
        self.assertEqual(status, 200, f"login failed for {username}: {payload}")
        token = payload.get("token")
        self.assertTrue(isinstance(token, str) and len(token) > 10)
        return str(token)

    def test_ocr_routes_policy_413_and_zero_egress(self) -> None:
        """Verifies /api/ocr/* contracts, reviewer RBAC, 413 cap, 409 policy ask, and zero egress."""
        admin_token = self._login(ADMIN_USER, ADMIN_PASSWORD)

        # Create a reviewer user to verify read-only RBAC boundaries.
        status, created_rev = self._request(
            "POST",
            "/api/auth/users",
            body={
                "username": "rev_contract",
                "password": "TestReviewerPass#789",
                "role": "reviewer",
            },
            token=admin_token,
        )
        self.assertEqual(status, 201)
        self.assertEqual(created_rev.get("role"), "reviewer")
        reviewer_token = self._login("rev_contract", "TestReviewerPass#789")

        # 1. GET /api/health responsive (200) and GET /api/network/status confirms external_calls == 0.
        status, health = self._request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(health.get("status"), "ok")
        self.assertEqual(health.get("external_calls"), 0)

        status, net_status = self._request("GET", "/api/network/status", token=admin_token)
        self.assertEqual(status, 200)
        self.assertEqual(net_status.get("external_calls"), 0)

        # 2. POST /api/ocr/jobs: 403 for reviewer, 202 Accepted for admin + GET /api/ocr/jobs/:id.
        import base64

        tiny_png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16).decode("ascii")
        status, rev_job = self._request(
            "POST",
            "/api/ocr/jobs",
            body={"image_b64": tiny_png_b64, "filename": "sample.png"},
            token=reviewer_token,
        )
        self.assertEqual(status, 403, f"expected 403 for reviewer job create, got {status}: {rev_job}")

        status, created_job = self._request(
            "POST",
            "/api/ocr/jobs",
            body={"image_b64": tiny_png_b64, "filename": "sample.png"},
            token=admin_token,
        )
        self.assertEqual(status, 202, f"expected 202 for admin job create, got {status}: {created_job}")
        job_id = created_job.get("job_id")
        self.assertTrue(isinstance(job_id, str) and job_id.startswith("ocr-job-"))

        status, fetched_job = self._request(
            "GET",
            f"/api/ocr/jobs/{job_id}",
            token=admin_token,
        )
        self.assertEqual(status, 200, f"expected 200 for GET /api/ocr/jobs/{job_id}: {fetched_job}")
        self.assertEqual(fetched_job.get("job_id"), job_id)
        self.assertIn(
            fetched_job.get("status"),
            {"queued", "running", "completed", "needs_review", "failed"},
        )

        # 3. GET /api/ocr/review-queue reachable (200) and returns items list.
        status, queue_resp = self._request("GET", "/api/ocr/review-queue", token=admin_token)
        self.assertEqual(status, 200, f"expected 200 for review-queue: {queue_resp}")
        self.assertIsInstance(queue_resp.get("items"), list)

        # 4. POST /api/ocr/docs/:id/pages/:page_no/correct returns 403 for reviewer.
        status, corr_resp = self._request(
            "POST",
            "/api/ocr/docs/d1/pages/1/correct",
            body={"text": "Valve HCVAA-101 verified OK."},
            token=reviewer_token,
        )
        self.assertEqual(status, 403, f"expected 403 for reviewer correction: {corr_resp}")

        # 5. 409 Conflict (approval_required) on mutating rag.index_doc without approved: true.
        status, ask_resp = self._request(
            "POST",
            "/api/workers/run",
            body={
                "worker": "rag",
                "action": "index_doc",
                "args": {
                    "document_id": "contract-doc-1",
                    "filename": "note.txt",
                    "text": "Sample unapproved index attempt.",
                },
            },
            token=admin_token,
        )
        self.assertEqual(status, 409, f"expected 409 approval_required, got {status}: {ask_resp}")
        self.assertEqual(ask_resp.get("error"), "approval_required")

        # 6. 413 Payload Too Large when Content-Length > 70 MiB (no need to send full payload).
        oversized = 70 * 1024 * 1024 + 1024
        raw_req = (
            f"POST /api/ocr/jobs HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{self.port}\r\n"
            f"Authorization: Bearer {admin_token}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {oversized}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(raw_req)
            chunks: list[bytes] = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
        raw_resp = b"".join(chunks).decode("utf-8", errors="replace")
        self.assertIn("413", raw_resp.splitlines()[0] if raw_resp else "")
        self.assertIn("Payload Too Large", raw_resp)

        # 7. Final sovereignty check: external_calls remains 0.
        status, net_after = self._request("GET", "/api/network/status", token=admin_token)
        self.assertEqual(status, 200)
        self.assertEqual(net_after.get("external_calls"), 0)


if __name__ == "__main__":
    unittest.main()
