<p align="center"><img src="assets/wordmark-viewer.png" width="470" alt="ServeUtil Viewer"></p>
<h1 align="center">Explore inference traces and hardware measurements</h1>

<p align="center"><strong><a href="https://haoyangping0324.github.io/ServeUtil-Viewer/">Web viewer</a> &nbsp;|&nbsp; <a href="https://haoyangping0324.github.io/ServeUtil-Viewer/guide.html">Documentation</a> &nbsp;|&nbsp; <a href="https://haoyangping0324.github.io/ServeUtil-Viewer/downloads.html">Desktop downloads</a> &nbsp;|&nbsp; <a href="README.zh-CN.md">简体中文</a></strong></p>

<p align="center"><a href="https://github.com/HaoyangPing0324/ServeUtil-Viewer/actions/workflows/desktop.yml"><img src="https://github.com/HaoyangPing0324/ServeUtil-Viewer/actions/workflows/desktop.yml/badge.svg" alt="Desktop and web CI"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-337b57" alt="Apache 2.0"></a></p>

Open the web viewer and choose **Open capture folder** to import a ServeUtil recording. You can also drop a single PyTorch trace. Start with CPU threads, GPU streams, cross-rank communication and resource curves on one timeline. Filter by node, rank, activity or depth. Drag a time interval and press **F** to zoom. Click an operator or kernel to inspect its original arguments.

[Explore a measured capture](https://haoyangping0324.github.io/ServeUtil-Viewer/inference-example.html)

[Desktop downloads and offline installation](https://haoyangping0324.github.io/ServeUtil-Viewer/downloads.html) · [Record a model with ServeUtil](https://haoyangping0324.github.io/ServeUtil/) · [Collector repository](https://github.com/HaoyangPing0324/ServeUtil)

The timeline and SQL engine use Perfetto. A ServeUtil plugin adds inference filters, measurement curves and calibrated utilization. [NOTICE](NOTICE)

The matching upstream source is pinned in the optional `third_party/perfetto` submodule. The packaged timeline loads the inference plugin from `serveutil_viewer/ui/inference-plugin.js`.
