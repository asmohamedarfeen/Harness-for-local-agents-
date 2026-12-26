"""Offline static verification tests for the LocalCodex sovereign web UI (React/TSX)."""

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
ALLOWED_EXACT_URLS = ("http://www.w3.org/2000/svg",)
REQUIRED_API_ROUTES = (
    "/api/health",
    "/api/auth/login",
    "/api/models",
    "/api/network/status",
    "/api/tasks",
    "/api/audit/events",
    "/api/workers/run",
    "/api/kb/documents",
    "/api/kb/ingest-folder",
    "/api/kb/jobs",
    "/api/kb/stats",
)
SOURCE_EXTS = ("*.ts", "*.tsx")


def _iter_source_files() -> list[Path]:
    files: list[Path] = []
    for pattern in SOURCE_EXTS:
        files.extend(sorted(SRC_DIR.rglob(pattern)))
    return sorted(files)


def _strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    return re.sub(r"//[^\n]*", "", text)


class TestFrontendOffline(unittest.TestCase):
    """Static checks enforcing offline sovereignty and safe DOM rendering."""

    def test_required_files_exist(self) -> None:
        required_files = [
            FRONTEND_DIR / "index.html",
            SRC_DIR / "styles" / "index.css",
            SRC_DIR / "services" / "api.ts",
            SRC_DIR / "main.tsx",
            SRC_DIR / "pages" / "LoginPage.tsx",
            SRC_DIR / "pages" / "WorkbenchPage.tsx",
            SRC_DIR / "pages" / "KnowledgePage.tsx",
            SRC_DIR / "pages" / "AuditPage.tsx",
            SRC_DIR / "pages" / "ModelsPage.tsx",
            SRC_DIR / "components" / "CitationDrawer.tsx",
        ]
        for path in required_files:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        components_dir = SRC_DIR / "components"
        component_files = sorted(components_dir.glob("*.tsx"))
        self.assertGreaterEqual(
            len(component_files),
            4,
            f"Expected at least 4 components in {components_dir}, found {len(component_files)}",
        )

    def test_relative_es_module_imports_resolve(self) -> None:
        src_files = _iter_source_files()
        self.assertGreater(len(src_files), 0, "No TS/TSX files found under frontend/src")
        unresolved: list[str] = []
        for src_file in src_files:
            content = src_file.read_text(encoding="utf-8")
            for match in IMPORT_RE.finditer(content):
                spec = match.group(1)
                base = (src_file.parent / spec).resolve()
                candidates = [
                    base,
                    base.with_suffix(".ts"),
                    base.with_suffix(".tsx"),
                    base / "index.ts",
                    base / "index.tsx",
                ]
                if not any(c.is_file() for c in candidates):
                    unresolved.append(f"{src_file.relative_to(REPO_ROOT)} -> {spec}")
        self.assertEqual(
            unresolved,
            [],
            "Unresolved relative imports found:\n" + "\n".join(unresolved),
        )

    def test_zero_external_urls(self) -> None:
        targets = [FRONTEND_DIR / "index.html", *_iter_source_files()]
        targets.extend(sorted(SRC_DIR.rglob("*.css")))
        violations: list[str] = []
        for path in targets:
            if not path.is_file():
                continue
            content = _strip_comments(path.read_text(encoding="utf-8"))
            for match in URL_RE.finditer(content):
                url = match.group(0)
                if url in ALLOWED_EXACT_URLS:
                    continue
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
        for src_file in _iter_source_files():
            code = _strip_comments(src_file.read_text(encoding="utf-8"))
            if ".innerHTML" in code or "dangerouslySetInnerHTML" in code:
                violations.append(str(src_file.relative_to(REPO_ROOT)))
        self.assertEqual(
            violations,
            [],
            f"Forbidden innerHTML/dangerouslySetInnerHTML usage found in: {violations}",
        )

    def test_api_service_defines_required_routes(self) -> None:
        api_file = SRC_DIR / "services" / "api.ts"
        self.assertTrue(api_file.is_file(), f"Missing {api_file}")
        content = api_file.read_text(encoding="utf-8")
        missing = [route for route in REQUIRED_API_ROUTES if route not in content]
        self.assertEqual(
            missing,
            [],
            f"Missing required API routes in frontend/src/services/api.ts: {missing}",
        )


if __name__ == "__main__":
    unittest.main()
