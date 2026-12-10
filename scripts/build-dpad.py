#!/usr/bin/env python3
"""Package web/ into a reproducible offline ZIP archive ready for dpad.games upload."""
from pathlib import Path
import re
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

MAX_FILES = 1000
MAX_ZIP_FILE = 200 * 1024 * 1024
MAX_TOTAL = 500 * 1024 * 1024

ANALYTICS_SCRIPT_TAG_RE = re.compile(
    r"[ \t]*<script\b[^>]*\bsrc=[\"'](?:\.?/)?(?:vercel-analytics\.js|_vercel/insights/[^\"']*)[\"'][^>]*>\s*</script>[ \t]*\r?\n?",
    re.IGNORECASE,
)
WEB_ONLY_BLOCK_RE = re.compile(
    r"[ \t]*<!--\s*WEB-ONLY:START\s*-->[\s\S]*?<!--\s*WEB-ONLY:END\s*-->[ \t]*\r?\n?",
    re.IGNORECASE,
)
WEB_ONLY_LINK_RE = re.compile(
    r"<a\b[^>]*\bdata-web-only-link\b[^>]*>(.*?)</a>",
    re.IGNORECASE | re.DOTALL,
)

FORBIDDEN_DPAD_HTML_TOKENS = (
    "vercel-analytics.js",
    "_vercel/insights",
    "web-only:start",
    "web-only:end",
    "data-web-only-link",
    "cross-bizarro",
    "cross_bizarro",
    "releases/latest",
    "apps.apple.com",
    "play.google.com",
    "stellar-nexus-game.vercel.app",
    "rubix-labs-hq.github.io/rent-ruckus",
    "aryarashid.github.io/perihelion-site",
    "stratus-game.vercel.app",
    "all-clankers-must-die.vercel.app",
    "www.rubixlabs.org",
    'href="https://dpad.games',
    "href='https://dpad.games",
)


def strip_web_only_html(html: str) -> str:
    cleaned = ANALYTICS_SCRIPT_TAG_RE.sub("", html)
    cleaned = WEB_ONLY_BLOCK_RE.sub("", cleaned)
    cleaned = WEB_ONLY_LINK_RE.sub(r"\1", cleaned)
    return cleaned


def runtime_files() -> list[str]:
    names = [
        name
        for name in ("index.html", "support.html", "privacy.html", "terms.html", "manifest.webmanifest", "favicon.ico")
        if (WEB / name).is_file()
    ]
    for folder in ("css", "assets", "js"):
        base = WEB / folder
        if not base.exists():
            continue
        names += sorted(
            path.relative_to(WEB).as_posix()
            for path in base.rglob("*")
            if path.is_file() and not path.name.startswith(".")
        )
    return [name for name in names if not name.endswith("vercel-analytics.js") and "_vercel/insights" not in name]


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "dist/bizarro-melee-dpad.zip"
    out.parent.mkdir(parents=True, exist_ok=True)
    files = runtime_files()
    assert "index.html" in files and (WEB / "index.html").is_file(), "web/index.html missing"
    assert len(files) <= MAX_FILES, f"Too many files: {len(files)}"

    total = 0
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in files:
            assert not rel.endswith("vercel-analytics.js") and "_vercel/insights" not in rel, (
                f"Analytics file must not be packaged: {rel}"
            )
            data = (WEB / rel).read_bytes()
            if rel.endswith(".html"):
                cleaned = strip_web_only_html(data.decode("utf-8"))
                lower = cleaned.lower()
                for token in FORBIDDEN_DPAD_HTML_TOKENS:
                    assert token not in lower, (
                        f"Web-only reference ({token}) leaked into packaged {rel}"
                    )
                data = cleaned.encode("utf-8")
            elif rel.endswith(".js"):
                lower = data.decode("utf-8", errors="ignore").lower()
                assert "vercel-analytics.js" not in lower and "_vercel/insights" not in lower, (
                    f"Analytics script reference leaked into packaged {rel}"
                )
            assert len(data) <= MAX_ZIP_FILE, f"File exceeds 200MB: {rel}"
            total += len(data)
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            zf.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

    assert total <= MAX_TOTAL, f"Total uncompressed size exceeds 500MB: {total}"
    print(f"{out}: {out.stat().st_size} bytes ({total} uncompressed), {len(files)} files")


if __name__ == "__main__":
    main()
