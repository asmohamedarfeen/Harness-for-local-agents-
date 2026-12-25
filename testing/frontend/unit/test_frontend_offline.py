"""Offline static verification tests for the LocalCodex sovereign web UI."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
FRONTEND_DIR = REPO_ROOT / "frontend"
SRC_DIR = FRONTEND_DIR / "src"

IMPORT_RE = re.compile(
    r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}/[^'"]+)['"]"""
)
URL_RE = re.compile(r"""https?://[^\s'"`<>)]+""", re.IGNORECASE)
ALLOWED_HOSTS = ("127.0.0.1", "localhost")
REQUIRED_API_ROUTES = (
    "/api/health",
    "/api/auth/login",
    "/api/models",
    "/api/network/status",
    "/api/tasks",
    "/api/audit/events",
    "/api/workers/run",
)


class TestFrontendOffline(unittest.TestCase):
    """Static checks enforcing offline sovereignty and safe DOM rendering."""

    def test_required_files_exist(self) -> None:
        required_files = [
            FRONTEND_DIR / "index.html",
            SRC_DIR / "styles" / "index.css",
            SRC_DIR / "services" / "api.js",
            SRC_DIR / "main.js",
            SRC_DIR / "pages" / "loginPage.js",
            SRC_DIR / "pages" / "workbenchPage.js",
            SRC_DIR / "pages" / "auditPage.js",
            SRC_DIR / "pages" / "modelsPage.js",
        ]
        for path in required_files:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        components_dir = SRC_DIR / "components"
        component_files = sorted(components_dir.glob("*.js"))
        self.assertGreaterEqual(
            len(component_files),
            4,
            f"Expected at least 4 components in {components_dir}, found {len(component_files)}",
        )

    def test_relative_es_module_imports_resolve(self) -> None:
        js_files = sorted(SRC_DIR.rglob("*.js"))
        self.assertGreater(len(js_files), 0, "No JS files found under frontend/src")
        unresolved: list[str] = []
        for js_file in js_files:
            content = js_file.read_text(encoding="utf-8")
            for match in IMPORT_RE.finditer(content):
                spec = match.group(1)
                target = (js_file.parent / spec).resolve()
                if not target.is_file():
                    unresolved.append(f"{js_file.relative_to(REPO_ROOT)} -> {spec}")
        self.assertEqual(
            unresolved,
            [],
            f"Unresolved relative imports found:\n" + "\n".join(unresolved),
        )

    def test_zero_external_urls(self) -> None:
        targets = [FRONTEND_DIR / "index.html"]
        targets.extend(sorted(SRC_DIR.rglob("*.js")))
        targets.extend(sorted(SRC_DIR.rglob("*.css")))
        violations: list[str] = []
        for path in targets:
            if not path.is_file():
                continue
            content = path.read_text(encoding="utf-8")
            for match in URL_RE.finditer(content):
                url = match.group(0)
                host_part = url.split("://", 1)[1].split("/", 1)[0].split(":", 1)[0].lower()
                if host_part not in ALLOWED_HOSTS:
                    violations.append(f"{path.relative_to(REPO_ROOT)}: {url}")
        self.assertEqual(
            violations,
            [],
            "External URLs are forbidden in offline UI:\n" + "\n".join(violations),
        )

    def test_zero_inner_html_usage(self) -> None:
        violations: list[str] = []
        for js_file in sorted(SRC_DIR.rglob("*.js")):
            content = js_file.read_text(encoding="utf-8")
            if ".innerHTML" in content:
                violations.append(str(js_file.relative_to(REPO_ROOT)))
        self.assertEqual(
            violations,
            [],
            f"Forbidden .innerHTML usage found in: {violations}",
        )

    def test_api_service_defines_required_routes(self) -> None:
        api_file = SRC_DIR / "services" / "api.js"
        self.assertTrue(api_file.is_file(), f"Missing {api_file}")
        content = api_file.read_text(encoding="utf-8")
        missing = [route for route in REQUIRED_API_ROUTES if route not in content]
        self.assertEqual(
            missing,
            [],
            f"Missing required API routes in frontend/src/services/api.js: {missing}",
        )


if __name__ == "__main__":
    unittest.main()
