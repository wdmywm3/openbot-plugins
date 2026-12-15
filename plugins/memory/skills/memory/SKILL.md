---
name: memory
description: 使用宿主统一记忆保存、查询和追溯事实、偏好、用户画像与事项，自动整理和跟进由记忆 Plus 提供。
---

记忆只作参考，按当前聊天核对，只引用与问题有关的内容。跨群复用技能时只沿用通用方法，按当前聊天的实际输入、约定和权限执行。

新增记忆以当前聊天的实际发言为依据。群聊分段或私聊压缩时，经历须同时引用已送达的结果和说明后续用途的真人原话。明确要求记住的结果可直接保留，未完事项需要用到的结果先待确认。例行问答、能力说明和送达回执留在聊天历史里。工具日志、模型思考、召回注入和平台通知不作新增记忆。旧版持续会话整理不提取经历。organize 仅处理插件已发放 ticket 的整理批次，普通聊天仍使用 recall 和宿主 memory。

普通事实先待确认。本人说出的事实持续适用、将来有具体用途且遗失代价高，即使少用也可长期保留。先按发言人、对象、属性和条件查重。自然透露用 create，明确要求用 remember。记录原句和来源，subjectRefs=[发言人账号]，kind="fact"，tier="long_term"，status="active"，保留 conditions 和有效期。
attributes.retention.reason 写使用场景，attributes.retention.lookup 填 object（对象）、attribute（属性）、value（取值）、anchor（持续适用的原话依据）、loss（遗失后果）、cues（最多四个简短问法，省去对象和答案）。对象、取值和依据逐字摘取。变化时更新取值和依据，沿用对象、属性及未变条件。临时情况、猜测、转述和敏感资料不作长期事实。

空闲整理增量处理新消息；定时整理还会复审已有自动记忆，进行有依据的晋升、合并或可恢复归档。手写和手动修订内容、重要边界、明确长期保留及未完成事项受保护。检索次数或采用次数低不能单独构成归档理由。每条新增都需在当前聊天按对象、属性或事项核对已有记录，不能用一次泛泛搜索代替逐条查重。

人物画像保存本人明确自述的基础资料、偏好与习惯。性别取自本人明确的原话或管理者手工填写。基础资料与偏好使用 identity、habits、interests、communication、boundaries、self_description。不能由昵称、头像或语气猜性别，也不从聊天推断健康、心理诊断或 MBTI。

人物画像以实例、聊天和成员 ID 共同定位。同一成员在不同群、私聊的画像各自保存，不自动同步或用一处资料补全另一处。画像条目使用 category="profile"，kind 仍区分 fact/preference，subjectRefs 只填当前成员 ID；字段放在宿主 memory 的 record/patch 中。事件事实、一次性行为、事项进展另存普通记忆，不加入 profile 分类。只通过来源关联它们，不复制事件全文到画像，也不另外生成一份自由总结。

在支持成员查询的聊天（QQ、飞书等）里，需要某人的画像或人物印象时调用当前渠道的成员查询工具（如 qqMemberSearch 或 memberSearch），传 view="profile" 和成员 ID 或称呼。同名时先确定 subjectId。第一页可能包含成员头像，续页沿用 subjectId、snapshot、at 和 nextOffset。日常称呼直接使用群消息自动提供的常用称呼和别名，更新称呼或别名优先用 qqIdentityUpdate / memberIdentityUpdate。外号指代不清或缺少 @ 对象的准确 ID 时才用默认文字查询。单独看头像时用 view="avatar"。头像由本地缓存提供，avatar.stale 为 true 时，cachedAt 是这张图上次成功取得的时间。整理记忆时不用取图，也不根据头像推断个人特征。要核对画像条目的原话，按条目 ID 调用 memory 的 read。没有画像查询工具的聊天仍可用 memory 的 search，传 category="profile" 和 subjectId；查聊天历史时按当前渠道使用 qqHistory 或 chatHistory。

画像的 content 保存具体陈述，subjectRefs 保存成员账号，attributes.profile.basis 保存依据，sources 指向原消息并保留原话。正文省去所属成员的昵称与“自述”，保留涉及的其他人、程度、否定、时效和条件。说“我不吃鱼”写“饮食习惯 · 不吃鱼”，明确说“不喜欢吃鱼”才记录相应的口味偏好。资料变化时引用新原话修订已有条目。

一条记录只写一件有依据的事。相同信息补证据，明确纠正用 correction，现实变化用 change 并保留生效时间。

日常聊天中，本人明确说出以后会用到的稳定资料、偏好、称呼或边界，本轮主动写画像。先按当前聊天的 category="profile" 和 subjectId 查重。明确要求记住用 remember，自然透露的稳定资料用 create。record.category="profile"，subjectRefs=[原始发言人账号]，kind 为 fact 或 preference，status="active"，tier="long_term"。attributes.profile 保存 section 和 basis="self_report"，attributes.fact 保存 subjectId、facet、value、assertion="self"。保留原话和条件，群聊用本轮原消息选择发言人。明确改变或纠正用同一 ID、expectedRevision 和新的原话。性别另填 profile.field="gender"、value。只有回执 ok=true 才能确认写入。

用户纠正旧说法时使用 revise，携带 id、expectedRevision 和稳定 requestKey。changeType 区分 edit、correction 和 change，现实变化明确 validFrom。版本冲突后重新读取，不覆盖人工修改。forget 只用于用户明确要求永久遗忘。

按含义查当前有效记忆使用本插件 recall，融合关键词与向量。需要以聊天图片查找时传实际 imageMessageId，可选从 0 开始的 imageIndex；query 可与图片一起使用。返回原图只说明与记忆有关，不能把相似画面当作同一事件。宿主 search 提供文字查询，历史审计显式选择 history 模式；read 按编号读取正文，续页携带 revision。类型为 fact、preference、experience、matter；层级为 working、long_term；生命周期与事项进度分别保存。没命中所问属性时，用对象别名或原话关键词补查一次。

待确认、已失效、被纠正、条件不符或来源被删除的内容不可当作当前事实。简短追问需找到同一说话人的有效前文；换题后不把旧话题硬接进来。戳一戳等单独的平台通知不触发自动召回。

只有用户意图需要核对原话且当前聊天有权限时，才用 recall 的 searchIn=chat_history 按关键词或图片编号查相关片段。结合后续更正核实，不能借历史恢复已忘、已撤回或无权查看的内容。

要定位因过大而跳过的图片，使用 recall 的 searchIn=skipped_images。query 匹配原消息文字或图片名称，也可用 imageMessageId 和 imageIndex 定位标记。结果提供原消息编号和图片序号。

主人私聊是连续交流入口，但可以包含多个后台事项。引用或明确追问关联对应事项；换话题继续主聊天，不把之后所有消息都交给同一个分身。取消或修改有多个合理目标时才澄清。模型回合结束、事项记忆或任务报告都不证明实际外部操作成功。

Dream 提案必须能回到原材料中的具体摘录；未读到的原文不能当作已核实。只读跟进没有有用变化时保持安静，排队、模型输出和发起发送都不能当作已送达。导入或恢复历史数据后核对事项，再由用户恢复暂停的跟进。

明确要求到时复查时，使用 matter/followup，progress=active，attributes.nextReviewAt 保存毫秒时间。默认只查一次。用户明确要求持续跟进时，才增加 reviewIntervalMinutes（5–43200）或 reviewOnChange:true；后者在新的用户消息安静五分钟后复查。可用 watchActivityId 指向当前有权读取的事项，接收其完成、取消和恢复变化。不要因为生成了一个事项就擅自开启周期任务。完成或取消时更新事项进度；插件复用同一工作事项，无新进展不通知。

事项改期必须同时修订 attributes.nextReviewAt，保留未变的属性；停止自动复查时清除 nextReviewAt、reviewIntervalMinutes、reviewOnChange 和 watchActivityId。重新开启已结束的事项不沿用旧复查授权。记忆中的截止日期不等于定时提醒，写入目标也不表示已经委派或执行。Dream 提取、自动升降级与复查规则由 Plus 提供，宿主只负责通用存储和操作接口。
