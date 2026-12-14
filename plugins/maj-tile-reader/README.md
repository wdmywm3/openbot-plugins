# 麻将牌面识别

在 OpenBot 插件市场安装并启用「麻将牌面识别」。发送一张雀魂风格的截图，请 Bot 识别手牌。尽量截取同一排连续的牌，保留每张牌的完整边缘。副露、牌河、赤五和普通五的区别需要自行核对。

首次启用时，OpenBot 准备 Python 3.12 环境，从 [Hugging Face 的固定版本](https://huggingface.co/xzhe121/mahjong_soul_vision-onnx/tree/d1da028b53b97e309e67ddfed6e4b61e85603f65) 下载约 345 MB 的权重和配置。文件按大小和 SHA-256 校验，已有匹配缓存时可直接复用。离线安装可先在「导入插件 → 插件模型」导入同一版本的 `model.onnx`、`config.json` 和 `preprocessor_config.json`，Python 依赖仍需单独准备。

插件通过当前聊天的附件接口读取截图，在本机用 CPU 识别。模型由 [pjura](https://huggingface.co/pjura/mahjong_soul_vision) 训练，[xzhe121](https://huggingface.co/xzhe121/mahjong_soul_vision-onnx) 导出 ONNX 版本，采用 [Apache 2.0 许可](https://huggingface.co/xzhe121/mahjong_soul_vision-onnx/blob/d1da028b53b97e309e67ddfed6e4b61e85603f65/LICENSE)。插件目录不包含权重、训练图片或测试截图。
