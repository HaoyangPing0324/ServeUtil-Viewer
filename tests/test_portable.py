import base64
import gzip
import json
import re
import tempfile
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

from serveutil_viewer.report import render, render_data


def payload(html):
    return json.loads(
        re.search(
            r'<script id="capture-data" type="application/json">(.*?)</script>', html
        )[1]
    )


class PortableReportTests(unittest.TestCase):
    def test_distinct_node_rank_and_cycle_groups_follow_manifest_order(self):
        from serveutil_viewer.offline import _capture_groups

        entries = [{"file": str(i), "node": node, "rank": rank} for i, (node, rank) in
                   enumerate([("A", 0), ("A", 1), ("B", "0"), ("A", 0)])]
        groups = _capture_groups(entries, {e["file"] for e in entries})
        self.assertCountEqual(groups, [("0", "1", "2", "3"), ("0", "2", "3"),
                                       ("0", "3"), ("0", "1", "3")])

        incomplete = [{"file": "pending", "pending": True}, {"file": "missing"},
                      {"file": "implicit"}, {"file": "explicit", "rank": "2"},
                      {"file": "another", "rank": "0"}]
        self.assertEqual(_capture_groups(incomplete, {"pending", "implicit", "explicit", "another"}),
                         [("implicit", "explicit", "another"), ("implicit", "explicit")])

    def test_full_capture_export_reads_the_embedded_files(self):
        from serveutil_viewer.offline import prepare_capture_download
        from serveutil_viewer.originals import _record

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            names = ["prefill/rank.json", "decode/rank.json.gz"]
            originals = [b'{"traceEvents":[]}', gzip.compress(b'{"traceEvents":[]}')]
            manifest = {"traces": [{"file": name, "rank": 0} for name in names]}
            rows = []
            for name, raw in zip(names, originals):
                path = root / name
                path.parent.mkdir()
                path.write_bytes(raw)
                rows.append({**_record(path, path.name), "sourcePath": name})
                path.unlink()

            def export(snapshot, destination):
                self.assertEqual(json.loads((snapshot / "capture.json").read_text()), manifest)
                self.assertEqual([(snapshot / name).read_bytes() for name in names], originals)
                destination.write_bytes(b'{"traceEvents":[]}')

            module = ModuleType("serveutil.raw_trace")
            module.export_full = export
            with patch.dict("sys.modules", {"serveutil.raw_trace": module}):
                prepare_capture_download(manifest, rows)
            saved = rows[0]["fullCapture"]
            self.assertEqual(saved["members"], names)
            self.assertEqual(gzip.decompress(base64.b64decode(saved["payload"])), b'{"traceEvents":[]}')
            self.assertNotIn("fullCapture", rows[1])

    def test_reopening_large_encoded_html_preserves_one_compression_layer(self):
        import random

        # Even after compression the encoded payload exceeds the compression threshold.
        content = base64.b64encode(random.Random(31).randbytes(1_100_000)).decode(
            "ascii"
        )
        data = {"schema": "serveutil.report/1", "note": content}
        with tempfile.TemporaryDirectory() as tmp:
            original = Path(tmp) / "source.html"
            render_data(data, original)
            with original.open("a") as f:
                f.write("<script>window.foreignReportScript = true;</script>")
            rebuilt = render(original)
            self.assertNotIn("window.foreignReportScript", rebuilt)
            encoded = payload(rebuilt)
            self.assertEqual(
                json.loads(gzip.decompress(base64.b64decode(encoded["payload"]))), data
            )

    def test_portable_report_json_and_gzip(self):
        data = {"schema": "serveutil.report/1", "engine": "torch", "traces": []}
        with tempfile.TemporaryDirectory() as directory:
            for name in ("report.json", "report.json.gz", "REPORT.JSON.GZ"):
                path = Path(directory) / name
                binary = json.dumps(data).encode()
                path.write_bytes(
                    gzip.compress(binary) if name.lower().endswith(".gz") else binary
                )
                self.assertEqual(payload(render(path)), data)

    def test_compressed_native_bytes_are_preserved(self):
        from serveutil_viewer.originals import from_html
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "worker.JSON.GZ"
            file.write_bytes(gzip.compress(b'{"traceEvents":[]}'))
            item, = from_html(render(file))
            self.assertEqual(base64.b64decode(item["payload"]),file.read_bytes())

    def test_capture_with_auxiliary_binary_and_alternate_writer(self):
        from serveutil_viewer.originals import from_html

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            original = b'{"traceEvents":[]}'
            alternate = b'{"baseTimeNanoseconds":1700000000000000001,"traceEvents":[]}'
            auxiliary = gzip.compress(b"\x0a\x02\x40\x01")
            (root / "primary.json").write_bytes(original)
            (root / "writer.json").write_bytes(alternate)
            (root / "aux.pftrace.gz").write_bytes(auxiliary)
            manifest = {"traces": [
                {"rank": "0", "file": "primary.json", "native_exports": ["writer.json"]},
                {"rank": "0", "file": "aux.pftrace.gz", "auxiliary": True},
            ]}
            (root / "capture.json").write_text(json.dumps(manifest))
            raw_folder = from_html(render(root))
            self.assertEqual([s["relative_path"] for s in raw_folder],
                             ["capture.json", "primary.json", "writer.json", "aux.pftrace.gz"])
            render_data({"schema": "serveutil.report/1", "traces": [], "note": "x" * 1_100_000},
                        root / "report.html")
            primary, variant, auxiliary_source = from_html(render(root))
            self.assertEqual(primary["kind"], "trace")
            self.assertEqual(variant["kind"], "export")
            self.assertEqual(variant["rawEpoch"], "1700000000000000001")
            self.assertEqual(gzip.decompress(base64.b64decode(variant["payload"])), alternate)
            self.assertEqual(auxiliary_source["kind"], "auxiliary")
            self.assertEqual(base64.b64decode(auxiliary_source["payload"]), auxiliary)

    def test_profiler_outputs_survive_raw_and_analyzed_html_round_trips(self):
        from serveutil_viewer.originals import from_html
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "memory.raw.json.gz"
            source.write_bytes(gzip.compress(b"[[1,2,32,0]]"))
            (root / "capture.json").write_text(json.dumps({
                "traces": [], "profiler_artifacts": [
                    {"cycle": 2, "file": source.name}, {"cycle": 1, "file": "missing.txt"},
                ],
            }))
            html = root / "portable.html"
            render(root, html)
            files = from_html(render(html))
            self.assertEqual([f["relative_path"] for f in files], ["capture.json", source.name])
            self.assertEqual(base64.b64decode(files[1]["payload"]), source.read_bytes())
            (root / "report.json").write_text(json.dumps({"traces": [], "schema": "serveutil.report/1"}))
            render(root, html)
            saved, missing = from_html(render(html))
            self.assertEqual((saved["kind"], saved["cycle"]), ("artifact", 2))
            self.assertEqual(base64.b64decode(saved["payload"]), source.read_bytes())
            self.assertTrue(missing["missing"])
