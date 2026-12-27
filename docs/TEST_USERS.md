# LocalCodex Test Users & Login Guide

> **Local testing only.** Never reuse these placeholder credentials outside loopback (`127.0.0.1`).  
> Currently, both `data/auth/users.json` and `rust_daemon/data/auth/users.json` are empty (`users: []`), and `start_local.sh` defaults to `LC_DEV_AUTH=0` (password-enforced mode).

---

## Suggested Test User IDs

| User ID (Username) | Role | Permissions | Example Local Password |
| :--- | :--- | :--- | :--- |
| `admin` | `admin` | Full access: create users, manage KB/ACL, audit chain verification, run workers, chat/agent | `local-admin-test-123` |
| `engineer` | `engineer` | Chat, agent tools, workspace editor, OCR, Python sandbox, deliverables, KB search/upload (scoped by role/dept) | `local-eng-test-123` |
| `reviewer` | `reviewer` | Read-only review: view audit chain & inspect results (blocked from dispatching workers via `/api/workers/run`) | `local-rev-test-123` |

---

## Option A — Fast Local Testing (Passwordless Dev Auth)

Restart with `--dev-auth` to enable quick role-pill login (`admin`, `engineer`, `reviewer`) with no password required:

```bash
./scripts/start_local.sh --dev-auth
```

Open **http://127.0.0.1:3000** and click any role pill to sign in.

---

## Option B — Hardened Mode (`LC_DEV_AUTH=0`, Password-Enforced)

### 1. Bootstrap the `admin` account on first boot

```bash
LC_ADMIN_USER=admin LC_ADMIN_PASSWORD='local-admin-test-123' ./scripts/start_local.sh
```

### 2. Log in as `admin` to get a JWT

```bash
ADMIN_TOKEN=$(curl -s -X POST http://127.0.0.1:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"local-admin-test-123"}' \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
```

### 3. Create `engineer` and `reviewer` test accounts

```bash
# Engineer
curl -s -X POST http://127.0.0.1:8080/api/auth/users \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"username":"engineer","password":"local-eng-test-123","role":"engineer"}'

# Reviewer
curl -s -X POST http://127.0.0.1:8080/api/auth/users \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d '{"username":"reviewer","password":"local-rev-test-123","role":"reviewer"}'
```

### 4. Sign in via the UI

Open **http://127.0.0.1:3000** and log in with any of the three accounts above (`admin`, `engineer`, or `reviewer`).

---

## Quick Verification

```bash
# Confirm active health and auth mode
curl -s http://127.0.0.1:8080/api/health

# Verify a user token
curl -s http://127.0.0.1:8080/api/auth/me \
  -H "Authorization: Bearer ${ADMIN_TOKEN}"
```
