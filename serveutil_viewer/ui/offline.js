let offlineBlobs;
async function convertPackagedTrace(win, trace, opts, src, openedFile) {
  if (opts.format === "json" && !opts.truncate) {
    const prepared = src && trace === openedFile && preparedJson(src);
    let stream;
    if (prepared) {
      const gzip = await originalBlob({payload:prepared});
      stream = gzip.stream().pipeThrough(new DecompressionStream("gzip"));
    } else if (trace === win.app.trace.traceInfo.source.file && !(src?.members && trace === openedFile)) {
      // Ask Trace Processor what it parsed. A .json extension alone could
      // also identify a CPU profile, an execution graph, or a memory export.
      const type = await win.app.trace.engine.query("select str_value from metadata where name='trace_type'");
      if (type.numRows() === 1 && type.firstRow({}).str_value === "json") {
        const magic = new Uint8Array(await trace.slice(0, 2).arrayBuffer());
        stream = trace.stream();
        if (magic[0] === 31 && magic[1] === 139) stream = stream.pipeThrough(new DecompressionStream("gzip"));
      }
    }
    if (stream) {
      const buffer = new win.Uint8Array(await new Response(stream).arrayBuffer());
      return {ok:true, result:{buffer, name:"trace.json"}};
    }
  }
  const message = (src?.members && trace === openedFile) || /\.tar(?:\.gz)?$/i.test(trace.name || "")
    ? "Save original keeps all selected workers and clocks in a Perfetto archive. To export all Chrome events, run serveutil export --full CAPTURE -o full.json on the original capture directory."
    : "Save the original recording and convert it with Perfetto traceconv. To include a binary trace’s JSON download in this HTML, install traceconv on the report generator’s PATH and export the report again.";
  return {ok:false, error:{serveutilConversion:true, title:uiText("Convert trace"), message:uiText(message)}};
}

function offlineTimelineFailed(generation, reason) {
  if (generation !== nativeGeneration) return;
  closeNative();
  offlineReport = true;
  document.body.classList.add("offline-fallback");
  document.querySelector(".reportActions").prepend(nativeSources.parentElement, saveOriginal);
  nativeSources.parentElement.hidden = saveOriginal.hidden || nativeSources.length < 2;
  document.getElementById("rawView").hidden = true;
  document.getElementById("legacyView").hidden = false;
  const status = document.getElementById("summary");
  status.textContent = uiText("Open this report in Chrome or Firefox for the complete timeline.");
  status.title = reason;
}

async function startPackagedTimeline(frame, src, generation) {
  const win = frame.contentWindow, doc = frame.contentDocument;
  // Cache decoded assets across rank changes. Object URLs belong to each
  // iframe and are released by the browser when its document is destroyed.
  if (!offlineBlobs) {
    const {paths, payloads} = JSON.parse(embeddedRuntime.textContent);
    offlineBlobs = Promise.all(Object.entries(payloads).map(async ([key, encoded]) => {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const blob = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).blob();
      return [key, blob];
    })).then(entries => {
      const byHash = new Map(entries);
      return Object.fromEntries(Object.entries(paths).map(([path, key]) => [path, byHash.get(key)]));
    });
  }
  const blobs = await offlineBlobs;
  if (generation !== nativeGeneration) return;
  const urls = {}, types = {js:"text/javascript", css:"text/css", wasm:"application/wasm", html:"text/html",
    json:"application/json", png:"image/png", woff2:"font/woff2", svg:"image/svg+xml"};
  for (const [name, blob] of Object.entries(blobs)) {
    urls[name] = win.URL.createObjectURL(blob.slice(0, blob.size, types[name.split(".").pop()] || "text/plain"));
  }
  async function rewrite(name, convert) {
    const text = convert(await blobs[name].text());
    if (generation !== nativeGeneration) return;
    win.URL.revokeObjectURL(urls[name]);
    urls[name] = win.URL.createObjectURL(new Blob([text], {type:types[name.split(".").pop()]}));
  }
  await Promise.all([
    rewrite("frontend.css", css => css.replace(/url\((assets\/[^)]+)\)/g, (_, path) => `url("${urls[path]}")`)),
    rewrite("assets/catapult_trace_viewer.html", html => html.replace('src="catapult_trace_viewer.js"', 'src="' + urls["assets/catapult_trace_viewer.js"] + '"')),
  ]);
  if (generation !== nativeGeneration) return;
  win.serveutilAssetUrls = urls;
  win.serveutilOfflineFailure = reason => offlineTimelineFailed(generation, reason);
  let file;
  win.serveutilOfflineConvert = (trace, opts) => convertPackagedTrace(win, trace, opts, src, file);
  win.history.replaceState(null, "", "about:srcdoc#!/?mode=embedded&enablePlugins=org.serveutil.Inference");
  const script = doc.createElement("script");
  script.src = urls["frontend_bundle.js"];
  const openFile = await new Promise((resolve, reject) => {
    win.serveutilOfflineReady = resolve;
    win.addEventListener("error", e => reject(new Error(e.message)), {once:true});
    script.onerror = () => reject(new Error("Could not load the packaged frontend"));
    doc.head.append(script);
  });
  if (generation !== nativeGeneration || !src) return;
  const blob = await originalBlob(src);
  if (generation !== nativeGeneration) return;
  file = timelineFile(win, blob, src);
  await openFile(file);
  if (generation === nativeGeneration) nativeStatus.textContent = "";
}
