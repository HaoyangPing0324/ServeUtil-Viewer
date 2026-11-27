"""Self-contained original attachments for the full trace workspace."""

import base64
import gzip
import json
import re

import ijson


def from_html(html):
    match = re.search(
        r'<script id="raw-sources" type="application/json">([\s\S]*?)</script>', html
    )
    if not match:
        return []
    records = json.loads(match[1])
    if not isinstance(records, list):
        raise ValueError("Invalid raw trace attachment list")
    return records


def _record(path, title, rank=None, node=None, kind="trace", *, raw=None):
    if raw is None:
        raw = path.read_bytes()
    already_gz = raw.startswith(b"\x1f\x8b")
    payload = raw if already_gz else gzip.compress(raw, compresslevel=1, mtime=0)
    return dict(
        name=path.name,
        title=title,
        rank=rank,
        node=node,
        kind=kind,
        compress_attachment=not already_gz,
        payload=base64.b64encode(payload).decode("ascii"),
    )


def _json_epoch(path):
    opener = gzip.open if path.suffix.lower() == ".gz" else open
    with opener(path, "rb") as src:
        try:
            value = next(ijson.items(src, "baseTimeNanoseconds"), None)
            if isinstance(value, (int, str)) and re.fullmatch(r"-?\d+", str(value)):
                return int(value)
        except (ijson.JSONError, EOFError, gzip.BadGzipFile):
            return None


def unavailable_export(file, entry):
    if entry.get("pending"):
        return "Native export is pending"
    if not file.is_file():
        return entry.get("export_error")


def attachments(path, report=None, *, manifest=None):
    if path.is_file():
        return [_record(path, path.name)]
    if manifest is None:
        manifest_path = path / "capture.json"
        if not manifest_path.exists():
            return []
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    m = manifest
    result = []
    same_host = len({entry.get("node") for entry in m["traces"]}) <= 1
    parsed = {
        (t.get("node"), t["rank"], t.get("source_path", t["file"])): t
        for t in (report or {}).get("traces", [])
    }
    nodes = {n["name"]: n for n in m.get("nodes", [])}
    for i, entry in enumerate(m["traces"]):
        f = (path / entry["file"]).resolve()
        if not f.is_relative_to(path.resolve()):
            raise ValueError("Trace outside capture directory")
        reason = unavailable_export(f, entry)
        if reason:
            result.append({"kind": "unavailable", "name": f.name, "sourcePath": entry["file"], "reason": reason})
            continue
        rank = str(entry["rank"] if entry.get("rank") is not None else i)
        item = _record(
            f,
            f"{rank} · {f.name}",
            rank,
            entry.get("node"),
            "auxiliary" if entry.get("auxiliary") else "trace",
        )
        trace = parsed.get(
            (entry.get("node"), rank, entry["file"]),
            parsed.get((entry.get("node"), rank, f.name), {}),
        )
        clock = nodes.get(entry.get("node"), {}).get("clock") or {}
        has_clock = same_host or (
            isinstance(clock.get("offset_ns"), int)
            and isinstance(clock.get("uncertainty_ns"), int)
        )
        if has_clock:
            if trace.get("source_epoch_ns") is not None and not entry.get("auxiliary"):
                item["epoch"] = trace["source_epoch_ns"]
            elif f.name.lower().endswith((".json", ".json.gz")):
                # Older reports lack the epoch, but the original Kineto file and
                # capture manifest still record its base and host correction.
                base = _json_epoch(f)
                if base is not None:
                    item["epoch"] = str(int(base) + clock.get("offset_ns", 0))
        item["sourcePath"] = entry["file"]
        result.append(item)
        variants = [(name, "export") for name in entry.get("native_exports", [])]
        if entry.get("native_binary"):
            variants.insert(0, (entry["native_binary"], "variant"))
        for name, kind in variants:
            file = (path / name).resolve()
            if not file.is_relative_to(path.resolve()):
                raise ValueError("Native export outside capture directory")
            variant = _record(file, f"{rank} · {file.name}", rank, entry.get("node"), kind)
            variant["sourcePath"] = entry["file"]
            if kind == "export" and (base := _json_epoch(file)) is not None:
                variant["rawEpoch"] = str(base)
            result.append(variant)
    for artifact in m.get("profiler_artifacts", []):
        file = (path / artifact["file"]).resolve()
        if not file.is_relative_to(path.resolve()):
            raise ValueError("Profiler output outside capture directory")
        item = _record(file, file.name, kind="artifact") if file.is_file() else {
            "name": file.name, "kind": "artifact", "missing": True,
        }
        result.append({**item, "cycle": artifact.get("cycle"), "sourcePath": artifact["file"]})
    return result
