# 搜索

在「插件 → 搜索 → 默认配置」选择服务商并保存 API Key。实例可分别为网页搜索和以图搜图选择「跟随插件默认」或「自定义」。自定义使用本实例的凭据。

- 网页搜索支持 AnySearch、Tavily、Exa、Brave 和 OpenAI 原生搜索。OpenAI 选项复用当前聊天的 Codex 或 Responses 主模型连接，所选模型和服务端需支持 web_search。AnySearch 不填 Key 可使用匿名服务。
- 直接提问或发送、引用图片询问出处。Bot 自行选择网页搜索、以图搜图及网页阅读。
- 按名称找图时可以读取图库、打开作品页、获取参考图并查看预览，再把选中的图片交给画图工具。
- 旧实例已设置的服务商和凭据保留在该实例。

OpenAI 原生搜索需要宿主模型接口支持 `web_search`。参考图通过宿主的流式读取与媒体接口交给当前聊天的画图工具。

## 以图搜图

默认关闭。选定一家服务时，原图只发给该服务。选「自动选择」时，模型根据画面和问题判断用途，插件依次尝试可用服务。动画截图优先查 trace.moe，再查 SauceNAO。插画优先查 SauceNAO。通用图片或专用搜索未命中时，先查百度千帆，再查 Google。未填密钥的服务会跳过，trace.moe 可单独关闭。相似图和转载页仅供查证。

| 服务 | 接入要求 | 本机请求上限 |
| --- | --- | --- |
| [百度千帆](https://cloud.baidu.com/doc/qianfan/s/Pmir40a3x) | 相似图搜索 API Key，JPEG 或 PNG，单图最多 4 MiB | 24 小时 100 次，每秒 1 次 |
| [Google Cloud Vision](https://docs.cloud.google.com/vision/docs/detecting-web) | 在启用结算的项目开启 Cloud Vision API 并填写密钥。编码后的整个请求最多 10 MB | 31 天 1000 次 |
| [SauceNAO](https://saucenao.com/user.php?page=search-api) | 搜索 API Key | 24 小时 100 次，30 秒 4 次，另按接口返回的剩余额度暂停 |
| [trace.moe](https://soruly.github.io/trace.moe-api/#/limits) | 免密钥，按出口 IP 计量。[商用需获许可](https://soruly.github.io/trace.moe-api/#/terms) | 24 小时 100 次，一次查一张 |

额度保护始终开启。各实例按服务共享滚动计数，即使使用不同密钥也共用上限。发出请求前先计数，失败或超时也占一次。达到上限就跳过该服务，固定服务模式会提示停止。计数不含图片、聊天内容或密钥。

本机无法得知其他应用、其他设备及启用保护前的用量。共用计费账户时，请同时核对服务商的额度和计费设置。模型调用费用另计。

验证时在插件仓库运行 `npm run test:search`，与宿主联调运行 `node tests/search-host.cjs <宿主目录>`。
