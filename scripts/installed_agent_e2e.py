#!/usr/bin/env python3
"""Run installed executable acceptance with private evidence and allowlisted receipts."""

import sys

from installed_agent_acceptance.runner import main
from installed_agent_acceptance.xc_api_prompts import print_catalog

if __name__ == "__main__":
    if sys.argv[1:2] == ["--xc-api-prompts"]:
        sys.exit(print_catalog(sys.argv[2:]))
    if sys.argv[1:2] == ["--xc-api-live"]:
        from installed_agent_acceptance.xc_api_live import main as live_main

        sys.exit(live_main(sys.argv[2:]))
    if sys.argv[1:2] == ["--xc-audit-live"]:
        from installed_agent_acceptance.xc_audit_live import main as audit_live_main

        sys.exit(audit_live_main(sys.argv[2:]))
    sys.exit(main())
