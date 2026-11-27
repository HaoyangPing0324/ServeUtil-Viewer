<p align="center"><img src="assets/wordmark-viewer.png" width="470" alt="ServeUtil Viewer"></p>
<h1 align="center">面向推理性能分析的时间线查看器</h1>

<p align="center"><strong><a href="https://haoyangping0324.github.io/ServeUtil-Viewer/viewer.html?lang=zh">网页版查看器</a> &nbsp;|&nbsp; <a href="https://haoyangping0324.github.io/ServeUtil-Viewer/zh/guide.html">文档</a> &nbsp;|&nbsp; <a href="https://haoyangping0324.github.io/ServeUtil-Viewer/zh/downloads.html">桌面下载</a> &nbsp;|&nbsp; <a href="README.md">English</a></strong></p>

<p align="center"><a href="https://github.com/HaoyangPing0324/ServeUtil-Viewer/actions/workflows/desktop.yml"><img src="https://github.com/HaoyangPing0324/ServeUtil-Viewer/actions/workflows/desktop.yml/badge.svg" alt="Desktop and web CI"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-337b57" alt="Apache 2.0"></a></p>

打开网页版，选择「打开采集目录」，导入 ServeUtil 输出的目录。也可以拖入单个 PyTorch trace。先在全局时间线上观察 CPU、GPU、跨 rank 通信和资源曲线，再按节点、rank、活动类型或嵌套深度筛选。拖选一个区间，按 **F** 放大，点击算子或 kernel 查看原始参数。

[打开实测样例](https://haoyangping0324.github.io/ServeUtil-Viewer/inference-example.html?lang=zh)

[桌面客户端下载与离线安装](https://haoyangping0324.github.io/ServeUtil-Viewer/zh/downloads.html) · [使用 ServeUtil 采集模型](https://haoyangping0324.github.io/ServeUtil/zh/) · [采集器仓库](https://github.com/HaoyangPing0324/ServeUtil)

时间线和 SQL 引擎基于 Perfetto，ServeUtil 插件提供推理筛选、测量曲线和标定利用率。 [NOTICE](NOTICE)

对应的上游源码固定在可选子模块 `third_party/perfetto` 中。打包的时间线加载 `serveutil_viewer/ui/inference-plugin.js` 提供的推理插件。
