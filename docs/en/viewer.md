# Explore an inference capture

Run `serveutil view CAPTURE`, open a capture folder in the web viewer, or open it in the desktop application. **ServeUtil Viewer** puts the recorded processes, CPU threads, GPU streams, communication and resource measurements on one timeline. All recorded slice levels and original names are selected initially. The viewer runs the pinned Perfetto UI. Its timeline, keyboard commands, flow arrows and selection tables are native. A ServeUtil plugin adds inference filters and hardware measurements to the same timeline.

Open **Display** for activity grouping, depth, names and resource curve style. The default lines span each measurement window and leave gaps where no data was collected. Select **Perfetto counter area** for the upstream counter display.

## Find meaningful work

Use **Download profiler output** for execution graphs, call stacks, memory exports and other files saved by the profiler. A cycle number identifies files exported for a specific recording window. Standalone HTML reports include these files. When opening a report from disk, use **Save original** to extract the timeline for analysis in the web or desktop viewer.

The initial tree follows the original process and thread hierarchy. Enable **Group tracks by activity** to group the recorded tracks by category and toggle groups individually. Choose a rank or source to inspect one worker. **Depth** can show the outer two levels, any recorded level or the leaves. **Activity** narrows slice tracks to CPU operators, GPU work, communication or copies. Switch back to **All events** to restore them. The original trace bytes are available through **Save original**. Query the loaded recording through **SQL** or **Data explorer**.

With **All nodes** selected, choosing a rank shows every worker with that rank. Select a node to narrow the timeline to one host. The source list also includes alternate PyTorch exports from each window so you can inspect their annotations or download the originals.

Open the timeline sidebar and choose **Overview** to inspect trace metadata and import errors, or **Metrics** to run Perfetto metrics on the selected source. A capture error appears beside the timeline title. Select it to see which worker or export was affected.

## Select an interval

Drag across time and tracks. The handles snap to nearby slice boundaries. Hold **Alt** to place a free boundary. Click a slice to inspect its arguments and follow its incoming or outgoing flows. The lower panel shows the selection and applicable aggregate tables. Drag its top edge to change the height. Use **W/S** to zoom, **A/D** to pan and **F** to frame a selection. Use **Interval** to jump to a recorded serving step.

## Read resource curves

Expand **Resource measurements** for available HBM, NVLink, PCIe and network bandwidth, GPU pipeline activity and shape-derived GEMM rates. Each rate has its own time scale: GEMM throughput covers the duration of its matched GPU kernel; hardware samples cover their collection interval. **Measurement windows** records the actual coverage, source, native units and available baseline. **Calibrated utilization** divides the observed rate by its measured reference. A bare PyTorch trace can show only metrics present in the trace or supported by recorded shapes.

For multi-rank captures, **Communication paths** associates matching endpoints and can focus a collective or a PD transfer. Cross-host timing requires calibrated clocks. Captures with independent clocks retain worker-local timing.

Export a standalone report with `serveutil report CAPTURE -o capture.html` and open it directly in Chrome or Firefox. The file includes the original attachments and about 18 MiB for the timeline engine. Offline, you can inspect nested tracks, drag across a time range, press **F** to zoom to it, and query the recording with **SQL**. Browsers that cannot start the engine still offer **Save original**. For older HTML exports, import the file in the web or desktop viewer.

Open the exported HTML directly or import it in the web or desktop viewer. Choose a node, rank, recording-cycle group or **All ranks**, then **Convert trace → Convert to .json**. The download contains the workers in the selected group. When you generate the HTML from a capture directory, `serveutil report` uses the full Chrome exporter for each distinct group whose recordings are Chrome JSON and have the required time origins. Each export retains its source metadata and clock corrections. In the standalone report, selecting an individual Chrome recording downloads its original JSON, decompressing it if necessary.

Use **Save original** for a Perfetto archive of exactly the workers you selected, including their clock manifest. Open the archive directly in Perfetto. The pinned upstream `traceconv` cannot convert multi-machine session statistics to Chrome JSON. For individual `.pftrace`, `.perfetto-trace` and `.proto` recordings, adding `traceconv` to the report generator’s `PATH` includes the converted JSON in the HTML. [Perfetto trace conversion guide](https://perfetto.dev/docs/quickstart/traceconv)

## Export for another tool

```bash
serveutil export CAPTURE -o overview.json
serveutil export --full CAPTURE -o full.json
serveutil export --full rank0.json rank1.json.gz --clocks clocks.json -o full.json
```

The default produces inference overview tracks. Full Chrome JSON export preserves original events, metadata, counters, flows, samples and stack frames with distinct IDs per source. Prefer the native TAR workspace for full multi-machine clock and identity semantics.

## Track and event validation

The Qwen3-0.6B H20 capture contains 190,250 Chrome trace records. The same recording was opened in the pinned Perfetto UI and in ServeUtil Viewer. Queries in the two browsers returned matching hashes for 135,972 slices (including timestamps, original IDs, parents and depths), 2,279,945 argument records and 26,609 flows. All 12 original track entries retained their names, identifiers and ancestor paths in the default layout. ServeUtil added 74 resource and analysis track entries. The public example uses anonymized metadata and event arguments.

To compare a recording yourself, build the web viewer with `python packaging/site.py`, install Playwright and Chromium, then run `python packaging/verify_parity.py TRACE_OR_CAPTURE` in the Viewer checkout. Pass a trace file or a capture directory containing `capture.json`. For a directory, the check opens the all-rank timeline, saves its originals and verifies each member against the recorded bytes before opening the same data in stock Perfetto. It compares the original SQL tables and views, track paths, commands, default shortcuts and current-trace menu entries. Two counters measure the time each browser spends importing the file. Only their timing values are normalized.
