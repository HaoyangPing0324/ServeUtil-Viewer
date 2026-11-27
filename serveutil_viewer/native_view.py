"""Serve the independently packaged upstream Perfetto UI and one caller-selected report."""

import base64
import hashlib
import io
import json
import mimetypes
import secrets
import shutil
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from urllib.parse import urlsplit
from zipfile import ZipFile


def workspace_assets(archive):
    """Adapt the pinned timeline for viewing local inference recordings."""
    name = "frontend_bundle.js"
    original = archive.read(name)
    registration = b"plugins.forEach((p) => pluginManager.registerPlugin(p, false));"
    if original.count(registration) != 1:
        raise ValueError("Unexpected Perfetto plugin registry in the pinned distribution")
    plugin = files("serveutil_viewer").joinpath("ui/inference-plugin.js").read_bytes()
    bundle = original.replace(
        registration,
        b"\n".join((registration, plugin, b"pluginManager.registerPlugin(ServeUtilPlugin);")),
    )
    # Embedded mode provides the messaging transport. The upstream standalone
    # sidebar and trace import diagnostics are useful in this mode as well.
    changes = (
        (b"new PerfettoUiEmbedder()", b"new DefaultEmbedder()"),
        (b'window.addEventListener("message", postMessageHandler, { passive: true });',
         b'window.addEventListener("message", postMessageHandler, { passive: true });'
         b'window.serveutilOpenFile = file => app.openTraceFromFile(file);'),
        (b"async function convertTraceToJson(trace) {",
         b"async function convertTraceToJson(trace) {\n"
         b"const prepared = window.serveutilPreparedJson?.(trace.traceInfo.source.file);\n"
         b"if (prepared) { download({content: await prepared, fileName: 'trace.json'}); return; }"),
        # A pending focus animation must not overwrite a later pan, zoom, or
        # interval jump. Animation frames update _visibleWindow directly.
        (b"setVisibleWindow(ts) {\n",
         b"setVisibleWindow(ts) {\n"
         b"if (this._animationStartTime !== void 0) { raf.stopAnimation(this.onAnimation);"
         b"this._animationStartTime = this._animationStartWindow = this._animationTargetWindow = void 0; }\n"),
        # The native Open trace command (also Ctrl/Cmd+O) must replace the
        # recording in the host too, so its curves and downloads follow suit.
        (
            b'name: "Open trace file",\n\t\t\t\tcallback: () => {\n\t\t\t\t\tinput.click();',
            b'name: "Open trace file",\n\t\t\t\tcallback: () => {\n'
            b'const frame = window.frameElement;\n'
            b'const picker = frame?.parentElement?.id === "nativeFrame" && '
            b'frame.ownerDocument.getElementById("file");\n'
            b'(picker || input).click();',
        ),
        (b"disabled: this.embeddedMode,", b"disabled: false,"),
        (b"hidden: this.initialRouteArgs.hideSidebar", b"hidden: this.initialRouteArgs.hideSidebar ?? this.embeddedMode"),
        (b"Object.keys(SIDEBAR_SECTIONS).map", b'["current_trace","convert_trace","settings"].map'),
        # Import sets the initial route after plugins register. A click before
        # that point would be silently redirected back to the timeline.
        (b'if (AppImpl.instance.embeddedMode) return;', b'if (AppImpl.instance.isLoadingTrace) return;'),
        (b'`img[src=${assetSrc("assets/brand.png")}].pf-sidebar__brand`', b'"strong", "ServeUtil Viewer"'),
    )
    for upstream, replacement in changes:
        if bundle.count(upstream) != 1:
            raise ValueError(f"Unexpected sidebar or embedder in the pinned UI: {upstream!r}")
        bundle = bundle.replace(upstream, replacement)

    manifest = json.loads(archive.read("manifest.json"))
    manifest["resources"][name] = "sha256-" + base64.b64encode(hashlib.sha256(bundle).digest()).decode()
    return {name: bundle, "manifest.json": json.dumps(manifest).encode()}


def unpack_perfetto(directory):
    """Populate an HTTP static site with the pinned official distribution."""
    directory.mkdir(exist_ok=True, parents=True)
    with files("serveutil_viewer").joinpath("vendor/perfetto-ui.zip").open("rb") as src:
        with ZipFile(src) as archive:
            archive.extractall(directory)
            for name, data in workspace_assets(archive).items():
                (directory / name).write_bytes(data)
    with files("serveutil_viewer").joinpath("vendor/Perfetto-LICENSE.txt").open("rb") as src:
        with (directory / "LICENSE.txt").open("wb") as dst:
            shutil.copyfileobj(src, dst)


@contextmanager
def viewer_server(document):
    """Expose only the report and packaged assets on a private loopback URL."""
    prefix = "/" + secrets.token_urlsafe(20) + "/"
    with (
        files("serveutil_viewer").joinpath("vendor/perfetto-ui.zip").open("rb") as src,
        ZipFile(src) as archive,
    ):
        members = set(archive.namelist())
        overrides = workspace_assets(archive)

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                path = urlsplit(self.path).path
                if path in (prefix, prefix + "index.html"):
                    f = document.open("rb")
                    length = document.stat().st_size
                    name = "index.html"
                elif path.startswith(prefix + "perfetto/"):
                    name = path.removeprefix(prefix + "perfetto/") or "index.html"
                    if name not in members:
                        self.send_error(404)
                        return
                    if name in overrides:
                        f = io.BytesIO(overrides[name])
                        length = len(overrides[name])
                    else:
                        f = archive.open(name)
                        length = archive.getinfo(name).file_size
                else:
                    self.send_error(404)
                    return
                with f:
                    self.send_response(200)
                    content_type = (
                        {"wasm": "application/wasm", "js": "text/javascript"}.get(
                            name.rsplit(".", 1)[-1]
                        )
                        or mimetypes.guess_type(name)[0]
                        or "application/octet-stream"
                    )
                    self.send_header("Content-Type", content_type)
                    self.send_header("Content-Length", str(length))
                    self.send_header("Referrer-Policy", "no-referrer")
                    self.end_headers()
                    try:
                        shutil.copyfileobj(f, self.wfile)
                    except (ConnectionResetError, BrokenPipeError):
                        pass

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{server.server_port}{prefix}"
            finally:
                server.shutdown()
                thread.join()
