# Frontend E2E Smoke Test (`smoke.spec.mjs`)

Verifies the offline LocalCodex workbench flow end-to-end:

1. Login against a local loopback `lc-server` daemon.
2. Zero non-loopback network requests (`127.0.0.1`, `localhost`, `::1` only).
3. Navigation across **Workbench**, **Knowledge**, **OCR Studio**, **Sandbox**, **Models**, and **Audit**.
4. Logout back to the login screen.

## Prerequisites

- Local `lc-server` running on `http://127.0.0.1:8080` (with an admin account or `LC_DEV_AUTH=1`).
- Frontend dev server or built preview running on `http://127.0.0.1:5173`.
- Playwright installed locally (offline cache or pre-installed browser binaries).

## Run Locally (Offline)

```bash
LC_FRONTEND_URL="http://127.0.0.1:5173" \
LC_API_URL="http://127.0.0.1:8080" \
LC_TEST_USER="admin" \
LC_TEST_PASSWORD="TestAdminPass#123" \
npx --offline playwright test testing/frontend/e2e/smoke.spec.mjs
```

If using a different port or credentials, override the `LC_*` environment variables above.
