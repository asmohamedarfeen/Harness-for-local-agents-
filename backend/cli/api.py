"""CLI command contract metadata matching ARCHITECTURE.md Section 16.

Replaces HTTP routes with CLI subcommands speaking ``stream-json`` / ACP to
the shared FastAPI daemon on ``127.0.0.1``.
"""

from __future__ import annotations

CLI_NAME = "localcodex"

COMMANDS: list[dict[str, str]] = [
    {
        "command": "run",
        "handler": "CliService.execute_command",
        "summary": "Submit prompt/files to local daemon with --mode and --stream-json.",
    },
    {
        "command": "approve",
        "handler": "CliService.execute_command",
        "summary": "Approve or reject a paused plan or ASK-gated tool batch.",
    },
    {
        "command": "rollback",
        "handler": "CliService.execute_command",
        "summary": "Rewind task workspace to a Shadow Git checkpoint.",
    },
    {
        "command": "models",
        "handler": "CliService.execute_command",
        "summary": "Inspect loaded local models, active hardware profile, and VRAM.",
    },
    {
        "command": "network-proof",
        "handler": "CliService.execute_command",
        "summary": "Print live zero-egress status and export sovereignty proof JSON.",
    },
    {
        "command": "acp",
        "handler": "CliService.execute_command",
        "summary": "Run optional ACP stdio JSON-RPC adapter over loopback daemon.",
    },
]
