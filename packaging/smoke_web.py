"""Open the static site, inspect a measured collective and import a local Kineto trace."""

import argparse
import base64
import functools
import gzip
import json
import shutil
import subprocess
import tarfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright
from native_trace import BINARY_TRACE
from verify_parity import check_members
from serveutil_viewer.originals import from_html
from serveutil_viewer.report import render, render_data


def verify_sql(page, sql, expected):
    frame = page.frame_locator("#nativeFrame iframe")
    page.wait_for_function(
        """() => document.querySelector("#nativeFrame iframe")?.contentWindow.serveutilTimeline""",
        timeout=90000,
    )
    page.locator("#servingControls").get_by_role("button", name="SQL", exact=True).click()
    editor = frame.locator(".cm-content")
    editor.fill(sql)
    frame.get_by_role("button", name="Run Query").click()
    frame.get_by_text(expected, exact=True).wait_for()


def verify_full_workspace(page):
    """Query two compressed workers with overlapping process IDs using upstream SQL."""
    originals = []
    for i in range(2):
        trace = {
            "traceEvents": [
                {
                    "ph": "X",
                    "cat": "custom",
                    "name": f"native-worker-{i}",
                    "ts": 1000,
                    "dur": 50,
                    "pid": 42,
                    "tid": 42,
                    "args": {"worker": i},
                }
            ]
        }
        raw = json.dumps(trace).encode()
        originals.append(
            {
                "name": f"worker-{i}.json.gz",
                "mimeType": "application/gzip",
                "buffer": gzip.compress(raw, mtime=0),
            }
        )
    page.route("https://**", lambda route: route.abort())
    page.locator("#file").set_input_files(originals)
    page.locator("#nativePanel").wait_for()
    verify_sql(
        page,
        "select 'verified ' || count(*) || ' slices across ' || "
        "(select count(distinct machine_id) from process) || ' workers' "
        "from slice where name glob 'native-worker-*'",
        "verified 2 slices across 2 workers",
    )
    with page.expect_download() as capture:
        page.locator("#saveOriginal").click()
    with tarfile.open(capture.value.path()) as archive:
        manifest = json.load(archive.extractfile("perfetto_manifest.json"))
        for entry, original in zip(
            manifest["perfetto_manifest"]["files"], originals, strict=True
        ):
            assert archive.extractfile(entry["path"]).read() == gzip.decompress(
                original["buffer"]
            )
    # Drop on the open timeline itself to replace a multi-rank capture.
    assert page.evaluate("""bytes => {
        const w = document.querySelector('#nativeFrame iframe').contentWindow;
        const transfer = new w.DataTransfer();
        transfer.items.add(new w.File([Uint8Array.from(bytes)], 'native.pftrace'));
        const target = w.document.querySelector('main') || w.document.body;
        for (const type of ['dragover', 'drop']) {
          const event = new w.DragEvent(type, {dataTransfer: transfer, bubbles: true, cancelable: true});
          target.dispatchEvent(event);
          if (!event.defaultPrevented) return false;
        }
        return true;
    }""", list(BINARY_TRACE))
    page.locator("#nativePanel").wait_for()
    verify_sql(
        page, "select name || ' lasted ' || dur from slice", "Binary slice lasted 3000"
    )

    # A partially readable recording retains its valid events and the native
    # import diagnostic. Users can inspect the error without running SQL.
    page.locator("#file").set_input_files({
        "name": "incomplete-counter.json", "mimeType": "application/json",
        "buffer": json.dumps({"traceEvents": [
            {"ph": "X", "ts": 10, "dur": 2, "pid": 1, "tid": 1, "name": "recorded op"},
            {"ph": "C", "ts": 25, "pid": 1, "tid": 1, "args": {"value": "missing"}},
        ]}).encode(),
    })
    frame = page.frame_locator("#nativeFrame iframe")
    frame.locator(".pf-topbar__error-box button").click()
    frame.locator(".pf-trace-info-page__header-title").wait_for()
    verify_sql(page, "SELECT name || '=' || value FROM stats WHERE name='json_parser_failure'",
               "json_parser_failure=1")


def verify_native_open_trace(page):
    """Open another file from the timeline and verify both sides of the viewer."""
    frame = page.frame_locator("#nativeFrame iframe")
    page.locator("#saveOriginal").focus()
    with page.expect_file_chooser() as toolbar_picker:
        page.keyboard.press("ControlOrMeta+o")
    assert toolbar_picker.value.element.get_attribute("id") == "file"
    toolbar_picker.value.set_files([])
    frame.locator(".pf-track__canvas").first.click(position={"x": 8, "y": 5})
    assert page.evaluate("window.serveutilMeasurements().length > 0")
    with page.expect_file_chooser() as picker:
        page.keyboard.press("ControlOrMeta+o")
    picker.value.set_files({
        "name": "replacement.pftrace", "mimeType": "application/octet-stream",
        "buffer": BINARY_TRACE,
    })
    page.wait_for_function("""() => document.querySelector('#saveOriginal') &&
        document.querySelector('#nativeSources')?.selectedOptions[0]?.textContent.includes('replacement')""")
    verify_sql(
        page, "select name || ' lasted ' || dur from slice", "Binary slice lasted 3000"
    )
    assert page.evaluate("window.serveutilMeasurements().length") == 0
    with page.expect_download() as saved:
        page.locator("#saveOriginal").click()
    assert saved.value.suggested_filename == "replacement.pftrace"
    assert Path(saved.value.path()).read_bytes() == BINARY_TRACE
    native = page.locator("#nativeFrame iframe").element_handle().content_frame()
    assert native.evaluate("app.trace.traceInfo.source.type === 'FILE' && app.trace.traceInfo.downloadable")
    # Exercise Perfetto's browser-download path without invoking a system save dialog.
    native.evaluate("window.showSaveFilePicker = undefined")
    frame.get_by_title("Show sidebar", exact=True).click()
    with page.expect_download() as saved:
        frame.get_by_role("button", name="file_download Download", exact=True).click()
    assert saved.value.suggested_filename == "replacement.pftrace"
    assert saved.value.path().read_bytes() == BINARY_TRACE


def verify_capture_cycles(page):
    # Use only the raw folder, with no precomputed report.
    base = 1_760_000_000_000_000_001
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        entries = []
        for i, rank in enumerate((0, 0, 1)):
            name = f"cycle-{i}.JSON.GZ"
            trace = {
                "baseTimeNanoseconds": base + 10_000 * i,
                "traceEvents": [
                    {
                        "name": "bytes",
                        "ph": "C",
                        "pid": 1,
                        "tid": 1,
                        "ts": 20,
                        "args": {"value": i},
                    }
                ],
            }
            (root / name).write_bytes(gzip.compress(json.dumps(trace).encode()))
            entries.append({"file": name, "rank": rank, "node": "host"})
        (root / "aux.json").write_text(
            json.dumps({"baseTimeNanoseconds": base, "traceEvents": []})
        )
        entries.append(
            {"file": "aux.json", "rank": 2, "node": "host", "auxiliary": True}
        )
        manifest = {
            "engine": "torch",
            "status": "complete",
            "traces": entries,
            "profiler_artifacts": [
                {"cycle": 0, "file": "first/stacks.txt"},
                {"cycle": 0, "file": "second/stacks.txt"},
                {"file": "execution.json.gz"},
                {"cycle": 1, "file": "missing.txt"},
            ],
            "nodes": [
                {"name": "host", "clock": {"offset_ns": 100, "uncertainty_ns": 10}}
            ],
        }

        def open_folder():
            (root / "capture.json").write_text(json.dumps(manifest))
            page.goto(page.url)
            page.locator("#captureFolder").set_input_files(root)
            page.wait_for_function(
                "report?.engine === 'torch' && report.traces.length === 3"
            )

        for item in manifest["profiler_artifacts"][:2]:
            path = root / item["file"]
            path.parent.mkdir()
            path.write_text(str(path.parent.name) + " 1234\n")
        graph = gzip.compress(b'{"schema":"1.1.1-chakra.0.0.4","nodes":[]}')
        (root / "execution.json.gz").write_bytes(graph)
        open_folder()
        outputs = page.get_by_role("combobox", name="Download profiler output")
        assert outputs.is_visible()
        with page.expect_download() as saved:
            outputs.select_option(label="execution.json.gz")
        assert Path(saved.value.path()).read_bytes() == graph
        for item in manifest["profiler_artifacts"][:2]:
            label = "Cycle 0 · stacks.txt (" + item["file"] + ")"
            with page.expect_download() as saved:
                outputs.select_option(label=label)
            assert saved.value.suggested_filename == "stacks.txt"
            assert Path(saved.value.path()).read_bytes() == (root / item["file"]).read_bytes()
            assert outputs.input_value() == ""
        assert outputs.locator("option").last.is_disabled()
        assert not any("stacks.txt" in name for name in page.locator("#nativeSources option").all_text_contents())
        assert page.evaluate("report.time_origin_unix_ns") == str(base + 20_100)
        assert page.evaluate("report.traces.map(t => t.rank_origin_us)") == [0, 10, 20]
        assert page.evaluate("report.traces.map(t => t.rank_origin_unix_ns)") == [
            str(base + 20_000 + i * 10_000) for i in range(3)
        ]
        assert page.locator("#rank option").count() == 3
        assert page.evaluate("rows.filter(r=>r.kind==='counter').map(r=>r.points)") == [
            [[0, 0], [10, 1]],
            [[20, 2]],
        ]
        page.locator("#node").select_option("host")
        with page.expect_download() as download:
            page.locator("#saveOriginal").click()
        with tarfile.open(download.value.path()) as archive:
            files = json.load(archive.extractfile("perfetto_manifest.json"))[
                "perfetto_manifest"
            ]["files"]
            assert len(files) == len(entries)
            for member, entry in zip(files, entries, strict=True):
                raw = (root / entry["file"]).read_bytes()
                assert archive.extractfile(member["path"]).read() == (
                    gzip.decompress(raw) if entry["file"].endswith(".GZ") else raw
                )
        page.locator("#rank").select_option("0")
        assert (
            page.locator("#nativeSources option:checked").inner_text()
            == "0 · all cycles"
        )
        # A capture from the standalone collector includes a precomputed JSON report.
        recorded = page.evaluate("JSON.parse(JSON.stringify(report))")
        recorded["timing"] = {"migration_test": 123}
        (root / "report.json").write_text(json.dumps(recorded))
        open_folder()
        assert page.evaluate("report.timing.migration_test") == 123
        (root / "report.json").unlink()
        # Open the same pre-report capture through its portable HTML attachment.
        portable = render(root)
        page.goto(page.url)
        page.locator("#file").set_input_files({
            "name": "cycles.html", "mimeType": "text/html", "buffer": portable.encode()
        })
        page.wait_for_function("report?.engine === 'torch' && report.traces.length === 3")
        assert page.evaluate("report.time_origin_unix_ns") == str(base + 20_100)
        verify_sql(page, "select 'counter samples ' || count(*) from counter", "counter samples 3")

        entries[2]["node"] = "uncalibrated"
        open_folder()
        assert not page.evaluate("report.aligned")
        assert page.locator("#clock option[value=utc]").count() == 0
        assert page.locator("#clock option[value=local_utc]").count() == 1

        # Old observe() captures listed an execution graph as another worker.
        manifest["profiler_artifacts"].remove({"file": "execution.json.gz"})
        entries.append({"file": "execution.json.gz", "native_output": True, "rank": "0"})
        recorded["traces"].append({"file": "execution.json.gz", "native_only": True, "rank": "0",
                                   "events": [], "counters": []})
        (root / "report.json").write_text(json.dumps(recorded))
        open_folder()
        assert "execution.json.gz" in outputs.locator("option").all_text_contents()
        with TemporaryDirectory() as out:
            portable_path = Path(out) / "capture.html"
            render(root, portable_path)
            original_url = page.url
            page.goto(portable_path.as_uri())
            page.wait_for_function("report?.traces.length === 3")
            with page.expect_download() as saved:
                outputs.select_option(label="execution.json.gz")
            assert Path(saved.value.path()).read_bytes() == graph
            page.locator("#nativeSources").select_option(label="host · all ranks")
            with page.expect_download() as saved:
                page.locator("#saveOriginal").click()
            with tarfile.open(saved.value.path()) as archive:
                files = json.load(archive.extractfile("perfetto_manifest.json"))["perfetto_manifest"]["files"]
                assert len(files) == 3
            page.goto(original_url)


def verify_failed_capture(page):
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "complete.pftrace").write_bytes(BINARY_TRACE)
        (root / "writing.pftrace").write_bytes(b"partial")
        manifest = {"engine": "torch", "status": "failed", "error": "callback stopped the run",
                    "traces": [
                        {"file": "failed.json", "export_error": "writer stopped"},
                        {"file": "complete.pftrace", "native_output": True},
                        {"file": "writing.pftrace", "pending": True},
                    ]}
        (root / "capture.json").write_text(json.dumps(manifest))
        for mode in ("folder", "portable folder", "portable report"):
            page.goto(page.url)
            if mode == "folder":
                page.locator("#captureFolder").set_input_files(root)
            else:
                page.locator("#file").set_input_files({
                    "name": "interrupted.html", "mimeType": "text/html", "buffer": render(root).encode(),
                })
            verify_sql(page, "select name || ' lasted ' || dur from slice", "Binary slice lasted 3000")
            assert page.locator("#nativeSources option").count() == 1
            page.locator("#captureIssue").click()
            for reason in ("callback stopped the run", "writer stopped", "Native export is pending"):
                assert reason in page.locator("#details").inner_text()
            with page.expect_download() as saved:
                page.locator("#saveOriginal").click()
            assert Path(saved.value.path()).read_bytes() == BINARY_TRACE
            if mode == "portable folder":
                (root / "report.json").write_text(page.evaluate("JSON.stringify(report)"))


def verify_rank_across_nodes(page):
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        entries = []
        for node, rank in (("prefill", "0"), ("decode", "0"), ("decode", "1")):
            name = f"{node}-{rank}.json"
            event = dict(ph="X", cat="cpu_op", ts=10, dur=1, pid=1, tid=1, name=f"worker-{node}-{rank}")
            (root / name).write_text(json.dumps({"baseTimeNanoseconds": 1_760_000_000_000_000_001,
                                                "traceEvents": [event]}))
            entries.append(dict(file=name, rank=rank, node=node))
        (root / "transport.pftrace.gz").write_bytes(gzip.compress(BINARY_TRACE))
        entries.append(dict(file="transport.pftrace.gz", rank="0", node="decode", auxiliary=True))
        alternate = {"baseTimeNanoseconds": 1_760_000_000_000_002_001,
                     "traceEvents": [dict(ph="X", cat="cpu_op", ts=8, dur=1, pid=1, tid=1, name="annotated prefill")]}
        (root / "annotated.json").write_text(json.dumps(alternate))
        entries[0]["native_exports"] = ["annotated.json"]
        (root / "decode").mkdir()
        (root / "decode/annotated.json").write_text(json.dumps(alternate).replace("annotated prefill", "annotated decode"))
        entries[1]["native_exports"] = ["decode/annotated.json"]
        nodes = [dict(name=node, clock=dict(offset_ns=offset, uncertainty_ns=1))
                 for node, offset in (("prefill", 0), ("decode", 3000))]
        (root / "capture.json").write_text(json.dumps(dict(engine="sglang", traces=entries, nodes=nodes)))
        page.goto(page.url)
        page.locator("#captureFolder").set_input_files(root)
        sql = "SELECT 'selected ' || group_concat(name, ',') FROM (SELECT name FROM slice ORDER BY name)"
        all_events = "selected Binary slice,worker-decode-0,worker-decode-1,worker-prefill-0"
        verify_sql(page, sql, all_events)
        with page.expect_download() as download:
            page.locator("#saveOriginal").click()
        saved = Path(download.value.path())
        check_members(root, saved)
        with tarfile.open(saved) as archive:
            members = json.load(archive.extractfile("perfetto_manifest.json"))["perfetto_manifest"]["files"]
            assert members[1]["clocks"]["offset_ns"] == 3000
            assert members[2]["clocks"]["sync_to"]["file"] == members[0]["path"]
            assert "clocks" not in members[3]
            assert archive.extractfile(members[3]["path"]).read() == BINARY_TRACE
        page.locator("#rank").select_option("0")
        verify_sql(page, sql, "selected Binary slice,worker-decode-0,worker-prefill-0")
        page.locator("#node").select_option("decode")
        verify_sql(page, sql, "selected Binary slice,worker-decode-0")
        page.locator("#node").select_option("")
        page.locator("#rank").select_option("")
        verify_sql(page, sql, all_events)
        variants = page.locator("#nativeSources option").filter(has_text="annotated.json")
        assert variants.all_text_contents() == ["0 · annotated.json (prefill / prefill-0.json)",
                                                "0 · annotated.json (decode / decode-0.json)"]
        page.locator("#nativeSources").select_option(variants.first.get_attribute("value"))
        verify_sql(page, sql, "selected annotated prefill")
        assert page.evaluate("String(nativeOffset())") == "8000"
        with page.expect_download() as download:
            page.locator("#saveOriginal").click()
        assert Path(download.value.path()).read_bytes() == (root / "annotated.json").read_bytes()

        # Older reports already contain the analysis but omit per-file clock bases.
        legacy = page.evaluate("JSON.parse(JSON.stringify(report))")
        origin = int(legacy.pop("time_origin_unix_ns"))
        legacy["kv_metrics"] = [
            {"status": "ok", "interval_ns": 10, "start_ns": origin + delta, "ts": delta / 1000}
            for delta in (-1023, 5799)
        ]
        for trace in legacy["traces"]:
            for key in ("source_epoch_ns", "raw_epoch", "raw_begin"):
                trace.pop(key, None)
        (root / "report.json").write_text(json.dumps(legacy))
        distance = """SELECT 'worker separation ' || (
          max(CASE WHEN name='worker-decode-0' THEN ts END) -
          max(CASE WHEN name='worker-prefill-0' THEN ts END)) FROM slice"""
        for portable in (False, True):
            page.goto(page.url)
            if portable:
                page.locator("#file").set_input_files({
                    "name": "legacy.html", "mimeType": "text/html", "buffer": render(root).encode(),
                })
            else:
                page.locator("#captureFolder").set_input_files(root)
            verify_sql(page, distance, "worker separation 3000")
            assert page.evaluate("report.time_origin_unix_ns") == str(origin)
            page.locator("#nativeSources").select_option(label="0 · decode-0.json")
            verify_sql(page, sql, "selected worker-decode-0")
            assert page.evaluate("String(nativeOffset())") == "7000"
        legacy["kv_metrics"][1]["start_ns"] += 1
        assert page.evaluate("async raw => (await unpack(raw)).time_origin_unix_ns ?? null",
                             json.dumps(legacy)) is None


def verify_device_finding_scope(page):
    hardware = dict(
        device="GPU-a",
        name="HBM read",
        metric="hbm.read",
        source="fixture",
        scope="device",
        unit="GB/s",
        points=[[10, 95, 0], [20, 94, 10], [30, 93, 20]],
        baseline={"value": 100},
    )
    findings = [dict(name="Sustained bandwidth pressure", ts=0, dur=30, device=hardware["device"], rank="local",
                     metric=hardware["name"], source=hardware["source"], reason="Above 90% of the reference", scope="device")]
    report = dict(
        schema="serveutil.report/1",
        engine="scope test",
        aligned=True,
        traces=[
            dict(
                rank=str(i),
                file=str(i),
                devices=[uuid],
                counters=[],
                events=[
                    dict(
                        kind="compute",
                        device="0",
                        lane="0",
                        name="matmul",
                        ts=0,
                        dur=30,
                    )
                ],
            )
            for i, uuid in enumerate(("GPU-a", "GPU-b"))
        ],
        hardware=[hardware],
        telemetry={},
        findings=findings,
    )
    page.locator("#file").set_input_files(
        {
            "name": "report.json",
            "mimeType": "application/json",
            "buffer": json.dumps(report).encode(),
        }
    )
    page.wait_for_function("report.engine === 'scope test'")
    for rank, count in (("", 1), ("0", 1), ("1", 0)):
        page.locator("#rank").select_option(rank)
        assert page.locator("#issues button").count() == count

    # Inspect the same selection in native Trace Processor, including a rank
    # that has neither the GPU counter nor the device-scoped finding.
    for rank, count in (("0", 2), ("1", 0), ("", 2)):
        page.locator("#rank").select_option(rank)
        verify_sql(page,
            "select 'resource tables ' || count(*) from sqlite_master "
            "where name in ('serveutil_samples','serveutil_series')",
            f"resource tables {2 if count else 0}")
        if count:
            verify_sql(page, "select 'visible series ' || count(*) from serveutil_series", "visible series 2")

    page.locator("#rank").select_option("0")
    assert "GPU-a" in page.locator("#issues button").inner_text()
    report["engine"] = "missing device activity"
    report["traces"][1]["device_activity_unavailable"] = "No CUDA kernels recorded."
    page.locator("#file").set_input_files({
        "name": "partial.json", "mimeType": "application/json", "buffer": json.dumps(report).encode()
    })
    page.wait_for_function("report.engine === 'missing device activity'")
    page.locator("#rank").select_option("1")
    page.get_by_role("button", name="Missing GPU activity").click()
    assert "No CUDA kernels recorded." in page.locator("#details").inner_text()
    page.locator("#closeDetails").click()
    page.locator("#rank").select_option("0")
    assert page.locator("#captureIssue").is_hidden()
    del report["traces"][1]["device_activity_unavailable"]
    # All 45 observations remain reachable even when they share a label.
    report["findings"] = [dict(name="Repeated GPU gap", rank="0", device="0",
                                ts=0, dur=i / 2) for i in range(1, 46)]
    report["engine"] = "repeated gaps"
    page.locator("#file").set_input_files({
        "name": "repeated.json", "mimeType": "application/json",
        "buffer": json.dumps(report).encode(),
    })
    page.wait_for_function("report.engine === 'repeated gaps'")
    assert page.locator("#issues button").count() == 1
    assert "22.5 µs" in page.locator("#issues button").inner_text()
    page.get_by_text("Other intervals (44)").click()
    page.wait_for_function("document.querySelectorAll('#issues button').length === 45")
    page.locator("#issues button").last.click()
    assert "Repeated GPU gap" in page.locator("#details").inner_text()


def verify_navigation(page, root):
    page.goto(root + "h20-decode.html")
    assert page.locator("#view").input_value() == "hierarchy"
    assert page.locator("#depth").input_value() == "all"
    page.locator("#view").select_option("overview")
    step = page.evaluate("String(stages.findIndex(s=>s.e.domain==='GPU' && s.e.name==='Decode'))")
    page.locator("#interval").select_option(step)
    page.locator("#names").select_option("original")
    assert page.locator("#interval").input_value() == step
    page.locator("#names").select_option("short")
    chart = page.locator("#chart")
    page.wait_for_function("typeof targets !== 'undefined' && targets.some(t => t.visible?.length)")
    chart.scroll_into_view_if_needed()
    def viewport():
        return page.evaluate("[windowStart, windowEnd]")
    def span():
        start, end = viewport()
        return end - start
    def point(fraction, y):
        box = chart.bounding_box()
        left = page.evaluate("titleWidth")
        return box["x"] + left + (box["width"] - left - 12) * fraction, box["y"] + y

    # On the measured decode excerpt the first lane spans the selected step.
    page.mouse.click(*point(0.53, 44))
    assert page.locator("#inspector").is_visible()
    assert page.locator("#inspector").bounding_box()["y"] < page.viewport_size["height"]
    assert page.evaluate("selection.type === 'event' && !!selection.event")
    assert "Decode" in page.locator("#details").inner_text()
    page.keyboard.press("r")
    assert page.evaluate("selection.type") == "area"
    page.keyboard.press("Escape")
    assert not page.locator("#inspector").is_visible()
    start_window = viewport()
    page.mouse.move(*point(0.25, 45))
    page.mouse.down()
    page.mouse.move(*point(0.55, 108), steps=5)
    page.mouse.up()
    assert viewport() == start_window
    assert page.evaluate("selection.tracks.size") >= 2
    assert "Duration" in page.locator("#details").inner_text()
    assert page.locator("#details tr").count() > 1
    handle = page.locator("#drawerResize")
    box = handle.bounding_box()
    old_height = page.locator("#inspector").bounding_box()["height"]
    page.mouse.move(box["x"]+80,box["y"]+4)
    page.mouse.down()
    page.mouse.move(box["x"]+80,box["y"]-75,steps=4)
    page.mouse.up()
    assert page.locator("#inspector").bounding_box()["height"] > old_height + 55
    chart.focus()
    page.keyboard.press("f")
    assert page.locator("#interval").input_value() == "custom"
    assert span() < (start_window[1] - start_window[0]) * 0.5
    before = viewport()
    page.keyboard.press("d")
    assert viewport()[0] > before[0]
    page.keyboard.press("a")
    before = span()
    page.keyboard.press("w")
    assert span() < before
    page.keyboard.press("s")
    before = viewport()
    page.keyboard.down("Shift")
    page.mouse.move(*point(0.6, 45))
    page.mouse.down()
    page.mouse.move(*point(0.45, 45), steps=4)
    page.mouse.up()
    page.keyboard.up("Shift")
    assert viewport()[0] > before[0]
    before = span()
    page.keyboard.down("Control")
    page.mouse.wheel(0, -100)
    page.keyboard.up("Control")
    page.wait_for_function("before => windowEnd-windowStart < before", arg=before)
    page.keyboard.press("q")
    assert not page.locator("#inspector").is_visible()
    page.keyboard.press("q")
    assert page.locator("#inspector").is_visible()
    page.keyboard.press("Escape")
    page.keyboard.press("Control+p")
    page.locator("#finderInput").fill("compute")
    page.locator("#finderInput").press("Enter")
    assert "compute" in page.locator("#details").inner_text()
    page.keyboard.press("Control+Shift+p")
    page.locator("#finderInput").fill("Full capture")
    page.locator("#finderInput").press("Enter")
    page.keyboard.press("?")
    assert page.locator("#shortcutDialog").is_visible()
    page.keyboard.press("Escape")
    # Click within the first sample's interval, not near its ending timestamp.
    page.goto(root + "sglang-erdma.html")
    page.wait_for_function("typeof targets !== 'undefined' && targets.some(t=>t.points?.length)")
    chart.scroll_into_view_if_needed()
    sample = page.evaluate("""() => {
        const t = targets.find(t=>t.points?.length > 1);
        const p = t.points[1];
        const ts = Math.max(windowStart, p[2]) + 0.2 * (p[0]-Math.max(windowStart,p[2]));
        return {fraction:(ts-windowStart)/(windowEnd-windowStart), y:t.y+15, value:p[1]};
    }""")
    chart.evaluate("(c,y)=>c.parentElement.scrollTop=Math.max(0,y-65)",sample["y"])
    page.mouse.click(*point(sample["fraction"], sample["y"]))
    assert page.evaluate("selection.point[1]") == sample["value"]
    assert "Original sample" in page.locator("#details").inner_text()


def verify_precise_selection(page, root):
    report = {
        "schema": "serveutil.report/1", "engine": "selection test", "aligned": True,
        "hardware": [], "findings": [], "traces": [{
            "rank": "0", "file": "worker", "counters": [], "events": [
                dict(kind="stage", domain="CPU", device="7", lane="3",
                     name="step", ts=0, dur=100),
                dict(kind="operator", device="7", lane="3", name="linear", ts=20, dur=25),
                dict(kind="runtime", device="7", lane="3", name="launch", ts=26, dur=3),
                dict(kind="compute", device="0", lane="1", name="kernel", ts=30, dur=10,
                     gemm={"dtype":"bfloat16","rate_unit":"TFLOP/s","flops":250_000_000}),
            ],
        }],
    }
    page.goto(root + "viewer.html")
    page.locator("#file").set_input_files({
        "name":"sample.json","mimeType":"application/json","buffer":json.dumps(report).encode()
    })
    page.wait_for_function("report?.engine === 'selection test'")
    chart = page.locator("#chart")
    def coords(name, time):
        point = page.evaluate("""([name, time]) => {
            const row = targets.find(t=>t.visible?.some(v=>v.e.name===name) || t.row.name===name);
            const r=canvas.getBoundingClientRect();
            return [r.left+titleWidth+(time-windowStart)/(windowEnd-windowStart)*plotWidth(),r.top+row.y+15];
        }""", [name,time])
        return point
    assert page.evaluate("report.traces[0].events.map(e=>e.depth)") == [1,2,3,1]
    page.locator("#depth").select_option("leaf")
    assert page.evaluate("rows.flatMap(r=>r.events||[]).map(e=>e.name).sort()") == ["kernel","launch"]
    page.locator("#depth").select_option("all")
    start,y=coords("linear",20)
    end,_=coords("linear",45)
    def drag(x1,y1,x2,y2):
        page.mouse.move(x1,y1)
        page.mouse.down()
        page.mouse.move(x2,y2,steps=5)
        page.mouse.up()
    drag(end-2,y,start+3,y)
    assert page.evaluate("[selection.start, selection.end]") == [20,45]
    assert "linear" in page.locator("#details table").inner_text()
    page.keyboard.down("Alt")
    drag(start+3,y,end-2,y)
    page.keyboard.up("Alt")
    assert page.evaluate("selection.start > 20 && selection.end < 45")
    # Resize both handles from the ruler; snap to the selected CPU lane.
    ruler=chart.bounding_box()["y"]+24
    drag(start+3,ruler,start+2+9,ruler)
    drag(start+11,ruler,start+2,ruler)
    drag(end-2,ruler,end-13,ruler)
    drag(end-13,ruler,end-3,ruler)
    assert page.evaluate("[selection.start, selection.end]") == [20,45]
    page.locator("#view").select_option("hardware")
    page.mouse.click(*coords("GEMM · bfloat16",35))
    assert "25 TFLOP/s" in page.locator("#details").inner_text()
    page.mouse.click(*coords("GEMM · bfloat16",65))
    assert page.locator("#inspector").is_hidden()


def verify_unified_workspace(page):
    frame = page.frame_locator("#nativeFrame iframe")
    verify_sql(page, "select 'nested CPU and flows ' || (exists(select 1 from slice where category='cpu_op' and depth>0) and exists(select 1 from flow) and exists(select 1 from serveutil_samples where value is not null))", "nested CPU and flows 1")
    controls = page.locator("#servingControls")
    controls.get_by_role("button", name="Timeline", exact=True).click()
    assert frame.locator(".pf-ui-main").is_visible()
    controls.locator("summary").click()
    group = controls.get_by_label("Group tracks by activity")
    assert not group.is_checked()
    group.check()
    cpu = controls.get_by_label("CPU", exact=True)
    cpu.uncheck()
    frame.locator('.pf-track[ref="CPU"]').wait_for(state="detached")
    cpu.check()
    frame.locator('.pf-track[ref="CPU"]').wait_for()
    levels=controls.get_by_label("Depth",exact=True)
    levels.select_option("top")
    levels.select_option("leaf")
    levels.select_option("all")
    # Check an actual drag and the aggregation in the component's original drawer.
    group.uncheck()
    controls.locator("summary").click()
    frame.locator('.pf-track[ref="CPU"]').wait_for(state="detached")
    lane = frame.locator('.pf-track[ref*="thread 1 (python3)"] > .pf-track__header > .pf-track__canvas').last
    lane.scroll_into_view_if_needed()
    assert page.locator("#captureIssue").is_hidden()
    box = lane.bounding_box()
    offset = {"x": 35, "y": box["height"] / 2}
    lane.hover(position=offset)
    box = lane.bounding_box()
    x, y = box["x"] + offset["x"], box["y"] + offset["y"]
    page.mouse.down()
    page.mouse.move(x+95,y,steps=8)
    page.mouse.up()
    page.wait_for_function("document.querySelector('#nativeFrame iframe').contentWindow.serveutilTimeline.range()?.tracks > 0")
    viewport = "document.querySelector('#nativeFrame iframe').contentWindow.serveutilTimeline.viewport().map(Number)"
    before = page.evaluate(viewport)
    selected = page.evaluate("document.querySelector('#nativeFrame iframe').contentWindow.serveutilTimeline.range()")
    start, end = int(selected["start"]), int(selected["end"])
    assert end - start < (before[1] - before[0]) / 2
    fitted = f"() => {{const [a,b]={viewport}; return a <= {start} && b >= {end} && b-a <= {(end-start)*1.5};}}"
    page.keyboard.press("f")
    page.wait_for_function(fitted)
    for action in ("outer-key", "button"):
        page.evaluate("([a,b]) => document.querySelector('#nativeFrame iframe').contentWindow.serveutilTimeline.go(a,b)", before)
        page.wait_for_function(f"() => {{const [a,b]={viewport}; return b-a > {(end-start)*2};}}")
        fit = controls.get_by_role("button", name="Fit selection (F)", exact=True)
        if action == "outer-key":
            fit.focus()
            page.keyboard.press("f")
        else:
            fit.click()
        page.wait_for_function(fitted)
    assert frame.get_by_text("Current Selection",exact=True).is_visible()

    frame.get_by_title("Show sidebar", exact=True).click()
    sidebar = frame.locator("nav.pf-sidebar")
    sidebar.locator('a[href="#!/info"]').click()
    frame.locator(".pf-trace-info-page__header-title").wait_for()
    sidebar.locator('a[href="#!/metrics"]').click()
    frame.locator(".pf-metrics-page").wait_for()
    sidebar.locator('a[href="#!/viewer"]').click()
    frame.locator(".pf-track__canvas").first.wait_for()
    sidebar.get_by_title("Hide sidebar", exact=True).click()

    # A custom native workspace can contain just one pinned track. Display
    # filters must keep its tree and the original workspace independently editable.
    native = page.locator("#nativeFrame iframe").element_handle().content_frame()
    native.evaluate("""() => {
        const t = app.trace, original = t.currentWorkspace;
        const custom = t.workspaces.createEmptyWorkspace('One worker');
        const node = original.flatTracks.find(n => n.uri && !n.uri.startsWith('serveutil/')).clone();
        custom.addChildLast(node);
        node.pin();
        window.workspaceAudit = {original, custom, node, roots: original.children.map(n => n.id)};
        t.workspaces.switchWorkspace(custom);
    }""")
    controls.locator("summary").click()
    controls.get_by_label("Resource measurements", exact=True).wait_for(state="detached")
    group.check()
    assert native.evaluate("""() => {
        const {original, custom, node, roots} = workspaceAudit;
        return original.children.map(n => n.id).join() === roots.join() &&
            custom.flatTracks.filter(n => n.uri).length === 1 && custom.hasPinnedTrack(node);
    }""")
    group.uncheck()
    assert native.evaluate("""() => {
        const {original, custom, node, roots} = workspaceAudit;
        return original.children.map(n => n.id).join() === roots.join() &&
            custom.children.length === 1 && custom.children[0] === node && custom.hasPinnedTrack(node);
    }""")
    native.evaluate("app.trace.workspaces.switchWorkspace(workspaceAudit.original)")
    controls.get_by_label("Resource measurements", exact=True).wait_for()


def verify_offline_report(browser, site):
    with TemporaryDirectory() as directory:
        document = Path(directory) / "capture.html"
        render(Path(site) / "inference-example.html", document)
        context = browser.new_context(offline=True, viewport={"width": 1400, "height": 900})
        try:
            page = context.new_page()
            network = []
            page.on("request", lambda request: network.append(request.url)
                    if request.url.startswith(("http:", "https:", "ws:", "wss:")) else None)
            page.goto(document.as_uri())
            verify_unified_workspace(page)
            assert not network, network
        finally:
            context.close()


def conversion_menu(page):
    page.wait_for_function("document.querySelector('#nativeFrame iframe')?.contentWindow.serveutilTimeline",
                           timeout=90000)
    frame = page.frame_locator("#nativeFrame iframe")
    frame.get_by_title("Show sidebar", exact=True).click()
    frame.get_by_text("Convert trace", exact=True).click()
    return frame.get_by_role("button", name="Convert to .json")


def verify_offline_group_download(browser, directory):
    names = ["worker0.json", "worker1.json", "worker2.json"]
    manifest = {"engine": "torch", "traces": []}
    events = []
    for i, name in enumerate(names):
        event = {"ph": "X", "name": name, "ts": 1, "dur": 10, "pid": i + 1, "tid": i + 1}
        events.append(event)
        (directory / name).write_text(json.dumps({"traceEvents": [event]}))
        manifest["traces"].append({"file": name, "rank": i % 2, "node": "A" if i < 2 else "B"})
    (directory / "capture.json").write_text(json.dumps(manifest))
    sources = from_html(render(directory))
    full = json.dumps({"traceEvents": events}).encode()
    first = next(s for s in sources if s["relative_path"] == names[0])
    first["fullCapture"] = {"members": names, "payload": base64.b64encode(gzip.compress(full)).decode()}
    node_json = json.dumps({"traceEvents": events[:2]}).encode()
    first["captureSubsets"] = [{"members": names[:2], "payload": base64.b64encode(gzip.compress(node_json)).decode()}]
    document = directory / "merged.html"
    render_data(None, document, raw_sources=sources)
    page = browser.new_page(offline=True)
    try:
        page.goto(document.as_uri())
        menu = conversion_menu(page)
        with page.expect_download() as download:
            menu.click()
        assert download.value.path().read_bytes() == full
        page.locator("#nativeSources").select_option(label="A · all ranks")
        menu = conversion_menu(page)
        with page.expect_download() as download:
            menu.click()
        assert download.value.path().read_bytes() == node_json
        page.locator("#nativeSources").select_option(label="0 · all nodes")
        conversion_menu(page).click()
        page.frame_locator("#nativeFrame iframe").get_by_text("Save original keeps all selected", exact=False).wait_for()
    finally:
        page.close()


def verify_offline_downloads(browser, directory, sources):
    """Exercise the menu, then compare downloaded bytes or native conversion results."""
    for source in sources:
        document = directory / "download.html"
        render(source, document)
        context = browser.new_context(offline=True)
        try:
            page = context.new_page()
            page.goto(document.as_uri())
            convert = conversion_menu(page)
            frame = page.frame_locator("#nativeFrame iframe")
            is_binary = ".pftrace" in source.suffixes
            if is_binary and not shutil.which("traceconv"):
                convert.click()
                frame.get_by_text("Save the original recording", exact=False).wait_for()
                frame.get_by_role("button", name="OK", exact=True).click()
                continue
            with page.expect_download() as download:
                convert.click()
            assert download.value.suggested_filename == "trace.json"
            actual = download.value.path().read_bytes()
            if is_binary:
                reference = directory / "reference.json"
                subprocess.run(["traceconv", "json", str(source), str(reference)], check=True)
                expected, received = json.loads(reference.read_bytes()), json.loads(actual)
                for result in (expected, received):
                    stats = result["metadata"]["trace_processor_stats"]
                    for timer in ("guess_trace_type_duration_ns", "parse_trace_duration_ns"):
                        stats.pop(timer, None)
                assert received == expected
            else:
                raw = source.read_bytes()
                assert actual == (gzip.decompress(raw) if source.suffix == ".gz" else raw)
        finally:
            context.close()


def verify(site):
    with ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(SimpleHTTPRequestHandler, directory=site)
    ) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as driver:
                browser = driver.chromium.launch()
                page = browser.new_page(viewport={"width": 1400, "height": 900})
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                root = f"http://127.0.0.1:{server.server_port}/"
                offline = Path(site).resolve().as_uri() + "/"
                verify_precise_selection(page, offline)
                verify_navigation(page, offline)
                page.goto(root+"guide.html")
                assert page.locator("html").get_attribute("lang") == "en"
                page.locator('.side a[href="bandwidth.html"]').click()
                page.locator("a.language").click()
                assert page.url.endswith("/zh/bandwidth.html")
                assert "0.51%" in page.locator("article").inner_text()
                page.locator('article a[href*="sglang-erdma.html"]').click()
                page.wait_for_function("document.documentElement.lang === 'zh-CN'")
                assert "选区资源" in page.locator("main").inner_text()
                metrics = page.locator("#metrics").inner_text()
                assert all(label in metrics for label in ["Node A /", "Node B /", "58.5 MB/s", "0.51%"])
                page.locator("#node").select_option("Node A")
                assert "Node B /" not in page.locator("#metrics").inner_text()
                page.locator("#viewerLanguage").click()
                assert page.locator("html").get_attribute("lang") == "en"
                page.goto(root + "zh/pd.html")
                page.locator("a.language").click()
                assert page.url.endswith("/pd.html")
                page.locator('article a[href*="sglang-pd.html"]').click()
                page.locator("#kvTable button").click()
                assert "7225344" in page.locator("#details").inner_text()
                rank = page.locator("#rank option").last.get_attribute("value")
                page.locator("#rank").select_option(rank)
                page.locator("#viewerLanguage").click()
                assert page.locator("#rank").input_value() == rank
                page.goto(root + "zh/downloads.html")
                page.set_viewport_size({"width": 390, "height": 844})
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                page.locator("a.language").click()
                assert page.url.endswith("/downloads.html")
                page.set_viewport_size({"width": 1400, "height": 900})
                page.goto(f"http://127.0.0.1:{server.server_port}/viewer.html")
                assert not page.get_by_role("button", name="Full Perfetto").count()
                assert page.locator("#examples a").count() == 1
                page.locator("#examples a").click()
                verify_unified_workspace(page)
                verify_native_open_trace(page)
                verify_offline_report(browser, site)
                with TemporaryDirectory() as tmp:
                    folder = Path(tmp)
                    binary = folder / "binary.pftrace"
                    binary.write_bytes(BINARY_TRACE)
                    compressed = folder / "trace.json.gz"
                    fixture = Path(__file__).resolve().parents[1] / "examples" / "decode.synthetic.json"
                    compressed.write_bytes(gzip.compress(fixture.read_bytes(), mtime=0))
                    verify_offline_downloads(browser, folder, [binary, compressed])
                    verify_offline_group_download(browser, folder)
                page.goto(root + "h20-allreduce.html")
                page.get_by_role("button", name="Rank 0 · all_reduce", exact=False).first.click()
                assert "Logical bytes" in page.locator("#details").inner_text()
                page.goto(root + "viewer.html")
                verify_full_workspace(page)
                verify_capture_cycles(page)
                verify_failed_capture(page)
                verify_rank_across_nodes(page)
                verify_device_finding_scope(page)
                assert not errors, errors
                browser.close()
        finally:
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", nargs="?", default="dist/site")
    verify(parser.parse_args().directory)
