"""Liveness probe for container health checks: `python -m local_llm_manager.healthcheck`.

Asks /healthz where the manager actually listens - DGXM_PORT, and DGXM_HOST when it is bound to one
address (e.g. `tailscale`, which resolves to this machine's Tailscale IP). A fixed 127.0.0.1:8090 would
mark a correctly running manager unhealthy whenever either setting differs from the default.
Exit status 0 = healthy, 1 = not.
"""

import sys
import urllib.request

from . import config


def probe_url() -> str:
    host = config.HOST
    if host == "tailscale":
        host = config.tailscale_ip()
    if host in ("", "0.0.0.0"):
        host = "127.0.0.1"
    elif host == "::":
        host = "::1"
    if ":" in host:  # an IPv6 address needs brackets in a URL
        host = f"[{host}]"
    return f"http://{host}:{config.PORT}/healthz"


def main() -> int:
    try:
        with urllib.request.urlopen(probe_url(), timeout=4) as r:
            return 0 if r.status == 200 else 1
    except (OSError, SystemExit) as e:  # SystemExit: `tailscale` set but no Tailscale address
        print(f"unhealthy: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
