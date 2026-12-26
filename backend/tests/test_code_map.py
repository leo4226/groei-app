"""docs/agents/code-map.md must keep matching the code it points at."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CODE_MAP = ROOT / "docs" / "agents" / "code-map.md"


def _code_files() -> list[str]:
    found = []
    for folder in ("backend", "frontend/src", "frontend/public/jaarquiz"):
        for path in (ROOT / folder).rglob("*"):
            relative = path.relative_to(ROOT).as_posix()
            if path.suffix in {".py", ".ts", ".tsx", ".html"} and ".venv" not in path.parts:
                found.append(relative)
    return found


def test_every_file_and_folder_in_the_code_map_exists():
    files = _code_files()
    folders = {parent.as_posix() for name in files for parent in Path(name).parents}
    missing = []
    for name in re.findall(r"`([\w./-]+(?:\.(?:py|tsx?|html)|/))`", CODE_MAP.read_text("utf-8")):
        if name.endswith("/"):
            known = any(f"/{folder}".endswith(f"/{name.rstrip('/')}") for folder in folders)
        else:
            known = any(f"/{path}".endswith(f"/{name}") for path in files)
        if not known:
            missing.append(name)
    assert not missing, f"not in the code any more: {missing}"


def test_every_page_and_router_is_in_the_code_map():
    text = CODE_MAP.read_text("utf-8")
    pages = [p.name for p in (ROOT / "frontend/src/pages").glob("*.tsx")]
    routers = [p.name for p in (ROOT / "backend/routers").glob("*.py") if p.name != "__init__.py"]
    missing = [name for name in pages + routers if f"`{name}`" not in text]
    assert not missing, f"add to docs/agents/code-map.md: {missing}"
