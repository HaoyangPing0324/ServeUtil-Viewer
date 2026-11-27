"""Package the pinned viewer assets for an exported, single-file report."""

import base64
import gzip
import hashlib
import io
import json
import logging
import shutil
import subprocess
import tempfile
from functools import lru_cache
from importlib.resources import files
from pathlib import Path
from zipfile import ZipFile

from .native_view import workspace_assets


def _convert_to_json(converter, source, directory):
    attachment = directory / "attachment"
    payload = source["payload"]
    with attachment.open("wb") as stream:
        for i in range(0, len(payload), 1024 * 1024):
            stream.write(base64.b64decode(payload[i:i + 1024 * 1024]))
    input_path = attachment
    if source.get("compress_attachment"):
        input_path = directory / "input"
        with gzip.open(attachment, "rb") as compressed, input_path.open("wb") as raw:
            shutil.copyfileobj(compressed, raw)
    output_path = directory / "trace.json"
    subprocess.run([converter, "json", str(input_path), str(output_path)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    if not output_path.stat().st_size:
        raise ValueError("traceconv produced an empty file")
    encoded = io.BytesIO()
    with output_path.open("rb") as raw, gzip.GzipFile(fileobj=encoded, mode="wb", compresslevel=3, mtime=0) as compressed:
        shutil.copyfileobj(raw, compressed)
    return base64.b64encode(encoded.getbuffer()).decode("ascii")


def prepare_conversions(sources):
    """Prepare Chrome JSON downloads for binary recordings when traceconv is installed."""
    converter = shutil.which("traceconv")
    if not converter:
        return sources
    converted = []
    for source in sources:
        name = source.get("name", "").lower().removesuffix(".gz")
        if (source.get("kind") in {"folder", "trace", "auxiliary", "variant", "export"}
                and name.endswith((".pftrace", ".perfetto-trace", ".proto"))
                and source.get("payload") and not source.get("chromeJson")):
            with tempfile.TemporaryDirectory() as temp:
                try:
                    source = {**source, "chromeJson": _convert_to_json(converter, source, Path(temp))}
                except (OSError, ValueError, subprocess.CalledProcessError) as exc:
                    logging.getLogger(__name__).warning("Could not prepare the JSON download for %s: %s",
                                                        source["name"], exc)
        converted.append(source)
    return converted


def _replace_once(script, original, replacement):
    if script.count(original) != 1:
        raise ValueError(f"Unexpected offline entry point in pinned UI: {original!r}")
    return script.replace(original, replacement)


@lru_cache(maxsize=1)
def runtime_json():
    vendor = files("serveutil_viewer").joinpath("vendor")
    paths, payloads = {}, {}
    with vendor.joinpath("perfetto-ui.zip").open("rb") as src, ZipFile(src) as archive:
        overrides = workspace_assets(archive)
        bundle = overrides["frontend_bundle.js"]
        for filename in (b"syntaqlite-runtime.js", b"syntaqlite-runtime.wasm", b"syntaqlite-sqlite.wasm"):
            bundle = _replace_once(bundle, b'new URL("/' + filename + b'", "" + __perfetto_import_meta_url__).href',
                                   b'window.serveutilAssetUrls["assets/' + filename + b'"]')
        # The file-origin iframe has its own offline CSP and receives its selected
        # File directly from the parent. Both use the same upstream FILE importer.
        changes = (
            (b"return rootUrl + relPath;", b"return window.serveutilAssetUrls[relPath];"),
            (b"setupContentSecurityPolicy();", b"/* Offline CSP set by the report. */"),
            (b"checkHttpRpcConnection().then(() => {", b"Promise.resolve().then(() => {"),
            (b"const cached = await cacheTrace(traceSource, uuid);", b"const cached = false;"),
            (b'if (app.httpRpc.newEngineMode === "USE_HTTP_RPC_IF_AVAILABLE") useRpc = (await HttpRpcEngine.checkConnection()).connected;',
             b"useRpc = false;"),
            (b'window.addEventListener("message", postMessageHandler, { passive: true });',
             b"window.serveutilOfflineReady(file => app.openTraceFromFile(file));"),
            (b"document.head.append(script);\n\t\tsetTimeout(() => scriptLoaded.resolve(globals), SCRIPT_LOAD_TIMEOUT_MS);",
             b"scriptLoaded.resolve(globals);"),
            (b"async function convertTrace(trace, opts) {",
             b"async function convertTrace(trace, opts) {\n"
             b"if (window.serveutilOfflineConvert) return window.serveutilOfflineConvert(trace, opts);"),
            (b"function maybeShowErrorDialog(err) {",
             b"function maybeShowErrorDialog(err) {\nif (err.serveutilConversion) {"
             b"showModal({title: err.title, content: err.message, buttons:[{text:'OK',primary:true}]}); return; }"),
            (b"const worker = this.worker;\n\t\t\tensureExists(precompiledWasmModule)",
             b"const worker = this.worker; worker.addEventListener('message', e => {"
             b"if (e.data?.serveutilInitError) window.serveutilOfflineFailure(e.data.serveutilInitError); });\n"
             b"\t\t\tensureExists(precompiledWasmModule)"),
            (b"AppImpl.instance.serviceWorkerController.install();", b"/* Packaged assets. */"),
            (b"app.analytics.initialize();", b"/* Local file. */"),
        )
        for original, replacement in changes:
            bundle = _replace_once(bundle, original, replacement)
        overrides["frontend_bundle.js"] = bundle
        overrides["engine_bundle.js"] = _replace_once(
            archive.read("engine_bundle.js"), b"wasmBridge.initialize(data.port, data.wasmModule);",
            b"wasmBridge.initialize(data.port, data.wasmModule).catch(e => self.postMessage({serveutilInitError:String(e)}));")
        overrides["LICENSE.txt"] = vendor.joinpath("Perfetto-LICENSE.txt").read_bytes()
        for name in sorted(set(archive.namelist()) | overrides.keys()):
            if name.endswith("/") or name in {"index.html", "traceconv_bundle.js", "traceconv.wasm"}:
                continue
            data = overrides[name] if name in overrides else archive.read(name)
            key = hashlib.sha256(data).hexdigest()
            paths[name] = key
            if key not in payloads:
                payloads[key] = base64.b64encode(gzip.compress(data, compresslevel=3, mtime=0)).decode("ascii")
    return json.dumps({"paths": paths, "payloads": payloads}, separators=(",", ":"))
