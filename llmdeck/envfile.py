"""Fill a freshly copied .env with random secrets; used by install.sh / install-macos.sh.

    python -m llmdeck.envfile <path>

Puts a random agent token on the (commented) DGXM_AGENT_TOKEN line, so agent mode only needs uncommenting.
The dashboard login stays the example's admin / admin, which the dashboard asks to change at the first login.
"""

import re
import secrets
import sys
from pathlib import Path


def fill(path: Path) -> None:
    text = path.read_text()
    text = re.sub(r"^(#\s*)?DGXM_AGENT_TOKEN=\s*$", lambda m: f"{m.group(1) or ''}DGXM_AGENT_TOKEN={secrets.token_hex(32)}",
                  text, flags=re.M)
    path.write_text(text)
    path.chmod(0o600)


if __name__ == "__main__":
    fill(Path(sys.argv[1]))
    print("Dashboard login: admin / admin - you choose your own password at the first login.")
