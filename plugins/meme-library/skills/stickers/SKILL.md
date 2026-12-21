---
name: stickers
description: 在聊天中按表达含义检索表情、查看候选原图，或收藏值得以后复用的聊天表情。
---

调用表情工具时，直接传入 `action=search` / `render` / `collect` / `remove` / `no_match` 及对应参数。回执为 `running` 时，用 `task({plugin: {action: "status", pluginId: "meme-library", jobId}})` 查询；重试同一提交时复用 `_requestKey` 和搜索结果。

结合候选的 `avoidContexts` 判断它容易用错的场合。对方继续斗图时可以接招，停下、换题或认真说事时就收住。候选不合适可用 `action=no_match` 记录原因。

按本轮指引把搜索记录和选中序号填入 `chatReply`。要给 `textTemplate: true` 的表情填字时，先调 `action=render`。填入要公开说的短句，思考框尽量在 20 字以内。图上已经把意思说完整时，直接发图即可。

用 `action=collect` 收藏值得复用的聊天梗或绘图成品。聊天图片传 `messageId` 与从 0 开始的 `imageIndex`，工具图片传完整 `url`。准备画新表情包前先用 `action=search` 查表情库，已有相同动作或含义的现成表情时直接发，不重复新增。画完的自制表情默认不自动收藏，应在亲自核对画面无误、或得到群友/用户确认满意后再调用 `action=collect`（传成品 `url`）。收藏后由插件在后台识图。

实例主人明确要求“把刚画的那张删掉”时，用同一工具调用 `action=remove`。从上文取那张已发送成品的完整 `url`，或传当前聊天里对应图片消息的 `messageId` 和从 0 开始的 `imageIndex`。区分用户给的参考图和你画的成品。多张图里说不清哪张时请主人引用或指明顺序。只评价画得不好、要求重画，或仅想撤回 QQ 消息时不触发图库删除。操作针对实例图库，共用这张收藏的聊天也会失去它。收到成功结果后再告知已从图库删除。
