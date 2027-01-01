"""
Set the LyraMate version everywhere and open its changelog section.

Usage:
    python scripts/bump-version.py 0.2.0           # release: version + changelog section
    python scripts/bump-version.py 0.2.0-dev.14 --app-only       # used by CI for dev builds

Files updated: VERSION, frontend/package.json, frontend/package-lock.json,
frontend/src-tauri/tauri.conf.json, frontend/src-tauri/Cargo.toml, frontend/src-tauri/Cargo.lock
and CHANGELOG.md, where [Unreleased] becomes [X.Y.Z] - today.
With --app-only only the frontend app files change (no VERSION, no changelog).
"""
import argparse
import datetime
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"
TAURI = FRONTEND / "src-tauri"
CRATE = "vrm"  # package name in Cargo.toml

SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")


def replace_once(path: Path, pattern: str, repl: str, flags: int = 0, count: int = 1) -> None:
    text = path.read_text(encoding="utf-8")
    new, n = re.subn(pattern, repl, text, count=count, flags=flags)
    if n == 0:
        sys.exit(f"Version not found in {path.relative_to(ROOT)}")
    # newline="" keeps the file's own line endings
    path.write_text(new, encoding="utf-8", newline="")


def bump_changelog(version: str) -> None:
    path = ROOT / "CHANGELOG.md"
    text = path.read_text(encoding="utf-8")
    if f"## [{version}]" in text:
        sys.exit(f"CHANGELOG.md already has a section for {version}")
    today = datetime.date.today().isoformat()
    new, n = re.subn(r"^## \[Unreleased\][ \t]*$", f"## [Unreleased]\n\n## [{version}] - {today}", text, count=1, flags=re.M)
    if n == 0:
        sys.exit("CHANGELOG.md has no '## [Unreleased]' section")
    path.write_text(new, encoding="utf-8", newline="")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("version", help="new version, e.g. 0.2.0 or 0.2.0-dev.14")
    parser.add_argument("--app-only", action="store_true", help="only the Tauri app files: no VERSION, no CHANGELOG.md")
    args = parser.parse_args()
    version = args.version.lstrip("v")
    if not SEMVER.match(version):
        sys.exit(f"'{version}' is not a valid version (X.Y.Z or X.Y.Z-suffix)")

    if not args.app_only:
        bump_changelog(version)  # first: it is the step most likely to refuse
        (ROOT / "VERSION").write_text(version + "\n", encoding="utf-8")
    # First "version" key only: the app's, not a dependency's.
    replace_once(FRONTEND / "package.json", r'("version":\s*")[^"]+(")', rf"\g<1>{version}\g<2>")
    replace_once(FRONTEND / "package-lock.json", r'("version":\s*")[^"]+(")', rf"\g<1>{version}\g<2>", count=2)
    replace_once(TAURI / "tauri.conf.json", r'("version":\s*")[^"]+(")', rf"\g<1>{version}\g<2>")
    replace_once(TAURI / "Cargo.toml", r'^(version\s*=\s*")[^"]+(")', rf"\g<1>{version}\g<2>", flags=re.M)
    replace_once(TAURI / "Cargo.lock", rf'(name = "{CRATE}"\r?\nversion = ")[^"]+(")', rf"\g<1>{version}\g<2>")
    print(f"Version set to {version}")


if __name__ == "__main__":
    main()
