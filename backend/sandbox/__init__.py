"""Zero-egress sandbox runner and Shadow Git checkpoint module.

Executes untrusted Python/tool workloads in ``--network none`` containers
(or Seatbelt/Landlock for local CLI) and manages ``.shadow_git/`` snapshots
and one-click rollbacks per ARCHITECTURE.md Sections 9 and 13.
"""

from backend.sandbox.service import SandboxService

__all__ = ["SandboxService"]
