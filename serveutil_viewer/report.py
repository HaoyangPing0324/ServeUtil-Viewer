"""Build portable ServeUtil Viewer reports and preserve original trace attachments."""
import base64
import gzip
import json
import os
import re
import tempfile
from importlib.resources import files
from pathlib import Path

import ijson


def open_text(path):
    return (gzip.open if path.suffix.lower() == ".gz" else open)(path, "rt", encoding="utf-8")


def _portable_data(path):
    """Recognize a portable report without loading a native Kineto trace into memory."""
    if not path.is_file():
        return None
    if path.suffix.lower() == ".html":
        html = path.read_text(encoding="utf-8")
        match = re.search(
            r'<script\s+id="capture-data"\s+type="application/json">([\s\S]*?)</script>',
            html,
            re.I,
        )
        if match is None:
            raise ValueError("This HTML file does not contain a ServeUtil report.")
        return json.loads(match[1])
    with open_text(path) as source:
        for prefix, kind, value in ijson.parse(source.buffer):
            if prefix == "traceEvents" and kind == "start_array":
                return None
            if (prefix, kind, value) == ("schema", "string", "serveutil.report/1"):
                source.seek(0)
                return json.load(source)
    return None


def render(path=None, destination=None, *, analyze=None, standalone=None):
    """Build a shareable HTML file from a capture, metrics report or original trace."""
    from . import originals

    data = None
    raw_sources = []
    manifest = None
    if path is not None:
        path = Path(path)
        if path.is_dir():
            manifest_path = path / "capture.json"
            if manifest_path.is_file():
                manifest_bytes = manifest_path.read_bytes()
                manifest = json.loads(manifest_bytes)
            if analyze is not None:
                data = analyze(path)
            if data is None and (path / "report.json").exists():
                data = _portable_data(path / "report.json")
            if data is None and (path / "report.html").exists():
                data = _portable_data(path / "report.html")
            if data is not None:
                raw_sources = originals.attachments(path, data if "traces" in data else None, manifest=manifest)
            else:
                # Reuse the browser's capture-folder importer for older raw captures.
                if manifest is None:
                    raise ValueError("The capture directory has no capture.json or report.")
                members = ["capture.json"]
                for entry in manifest["traces"]:
                    primary = (path / entry["file"]).resolve()
                    if not primary.is_relative_to(path.resolve()):
                        raise ValueError("File outside capture directory")
                    if originals.unavailable_export(primary, entry):
                        continue
                    members.append(entry["file"])
                    if entry.get("native_binary"):
                        members.append(entry["native_binary"])
                    members.extend(entry.get("native_exports", []))
                required = set(members)
                members.extend(a["file"] for a in manifest.get("profiler_artifacts", []))
                for name in dict.fromkeys(members):
                    file = (path / name).resolve()
                    if not file.is_relative_to(path.resolve()):
                        raise ValueError("File outside capture directory")
                    if name not in required and not file.is_file():
                        continue
                    item = originals._record(file, file.name, kind="folder",
                                             raw=manifest_bytes if name == "capture.json" else None)
                    item["relative_path"] = name
                    raw_sources.append(item)
        elif path.suffix.lower() == ".html":
            html = path.read_text(encoding="utf-8", errors="replace")
            if 'id="capture-data"' in html:
                data = _portable_data(path)
                raw_sources = originals.from_html(html)
            else:
                raw_sources = originals.attachments(path)
        else:
            opener = gzip.open if path.suffix.lower() == ".gz" else open
            with opener(path, "rb") as f:
                prefix = f.read(1024).lstrip()
            if data is None and prefix.startswith(b"{"):
                try:
                    data = _portable_data(path)
                except ijson.JSONError:
                    pass
            if data is None:
                raw_sources = originals.attachments(path)
                if analyze is not None and prefix.startswith(b"{"):
                    try:
                        data = analyze(path)
                    except ValueError as exc:
                        if "expected a PyTorch Chrome trace object" not in str(exc):
                            raise
    if (
        destination is not None
        and path
        and Path(destination).resolve() == Path(path).resolve()
    ):
        raise ValueError("choose an HTML output separate from the input")
    if standalone is None:
        standalone = destination is not None
    if standalone and manifest is not None:
        from .offline import prepare_capture_download

        prepare_capture_download(manifest, raw_sources)
    return render_data(data, destination, raw_sources=raw_sources, standalone=standalone)


def render_data(data, destination=None, *, raw_sources=(), standalone=None):
    root = files("serveutil_viewer").joinpath("ui")
    template = root.joinpath("index.html").read_text(encoding="utf-8")
    icon = base64.b64encode(root.joinpath("icon.png").read_bytes()).decode("ascii")
    template = template.replace("{{ICON}}", "data:image/png;base64," + icon)
    template = template.replace(
        "/* STYLE */", root.joinpath("style.css").read_text(encoding="utf-8")
    )
    template = template.replace(
        "/* IMPORT WORKER */",
        "/*"
        + root.joinpath("streamparser-LICENSE.txt").read_text(encoding="utf-8")
        + "*/\n"
        + root.joinpath("import-worker.js").read_text(encoding="utf-8"),
    )
    template = template.replace(
        "/* APPLICATION */", root.joinpath("app.js").read_text(encoding="utf-8")
    )
    template = template.replace(
        "/* FULL TRACE */", root.joinpath("raw.js").read_text(encoding="utf-8")
    )
    template = template.replace("/* TRANSLATIONS */", root.joinpath("language.js").read_text(encoding="utf-8"))
    template = template.replace("/* NAVIGATION */", root.joinpath("navigation.js").read_text(encoding="utf-8"))
    if standalone is None:
        standalone = destination is not None
    if standalone:
        from .offline import prepare_conversions

        raw_sources = prepare_conversions(raw_sources)
    raw_json = json.dumps(
        raw_sources, ensure_ascii=False, separators=(",", ":")
    ).replace("<", "\\u003c")
    template = template.replace("<!-- ORIGINALS -->", raw_json)
    payload = json.dumps(
        data, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).replace("<", "\\u003c")
    if len(payload) >= 1024 * 1024 and data.get("encoding") != "gzip+base64":
        compressed = gzip.compress(payload.encode("utf-8"), compresslevel=3, mtime=0)
        payload = json.dumps(
            {
                "encoding": "gzip+base64",
                "payload": base64.b64encode(compressed).decode("ascii"),
            }
        )
    html = template.replace("<!-- DATA -->", payload)
    if standalone:
        from .offline import runtime_json

        runtime = '<script type="application/json" id="offline-runtime">' + runtime_json() + '</script>'
        loader = root.joinpath("offline.js").read_text(encoding="utf-8")
        html = html.replace("</head>", runtime + "<script>" + loader + "</script></head>", 1)
    if destination is not None:
        destination = Path(destination)
        if destination.suffix.lower() != ".html":
            raise ValueError("choose an HTML output separate from the input")
        with tempfile.NamedTemporaryFile(
            "w", dir=destination.parent, encoding="utf-8", delete=False
        ) as f:
            temporary = Path(f.name)
            try:
                f.write(html)
                f.close()
                os.replace(temporary, destination)
            finally:
                temporary.unlink(missing_ok=True)
    return html
