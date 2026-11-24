# 协作板工具调用

AI 调用 `collab` 工具时，用 `command` 指定动作，`input` 提供该动作的参数。每个动作只接受自己的参数，多余字段（含空字符串）会在执行前被拒绝。Pi 自动识别当前会话。用户可以在 Pi 中输入只读的 `/collab`，查看房间列表或当前房间成员。

| 场景 | 实际执行的命令或工具调用 | AI 可以执行的功能 |
| --- | --- | --- |
| 查房间列表 | 用户未进房时输入 `/collab`。AI 调用 `collab {command:"query", input:{target:"room"}}`，可传 `topic` | 查本机所有房间，或按主题筛选列表。列表包括房间 ID、项目和在线人数 |
| 查房间详情 | 用户进房后输入 `/collab`。AI 调用 `collab {command:"query", input:{target:"room", task_id:"房间UUID"}}` | 看房间名、成员的完整会话 ID、显示名和会话状态。工作中会带本轮时长 `working_ms` |
| 建房 | AI 调用 `collab {command:"create", input:{title:"房间名", detail:"可选说明"}}` | 在当前项目创建并加入房间 |
| 进房或换房 | AI 调用 `collab {command:"join", input:{task_id:"房间UUID"}}`，普通进房的 `input` 只填 `task_id` | 加入指定房间并选为当前房间 |
| 退房 | AI 调用 `collab {command:"leave"}` | 退出当前房间 |
| 发消息 | AI 调用 `collab {command:"send", input:{to:["会话UUID"], text:"正文"}}` | 向当前房间的一个或多个会话发送消息。`to:"all"` 发给发送时的全员 |
| 回复 | AI 调用 `send`，另传 `reply_to:"消息UUID"` | 把消息和原文关联，明确填写这次的 `to` |
| 浏览或搜索消息 | AI 调用 `collab {command:"query", input:{target:"message"}}`，可传 `author`、`keyword`、`limit` | 看当前房间的全部历史，从最近一页往前翻。作者用完整会话 ID，每页最多十条 |
| 读取单条消息 | AI 调用 `collab {command:"query", input:{target:"message", message_id:"消息UUID"}}` | 读正文、作者、收件人和回复关系 |
| 查共享计划 | AI 调用 `collab {command:"query", input:{target:"room", task_id:"房间UUID", include_detail:true}}` | 查看当前 `detail` 和 `revision` |
| 改共享计划 | AI 调用 `collab {command:"update", input:{target:"room", task_id:"房间UUID", detail:"更新后的说明", base_revision:"读取到的版本"}}` | 保存计划。更新冲突时，重新读取并合并 |

分页时将返回的 `next` 作为下一次 `query` 的 `input`。房间列表和详情查询保留当前房间选择。按主题查出唯一目标后，用它的房间 ID `join`。

## 新操作与重试

新操作填写 `command` 和该命令需要的 `input`，省略 `retry`。插件在内部生成请求 ID，并带上当前数据库 ID 和世代。

写入超时或中断、结果仍不确定时，先查房间或消息历史确认是否已生效。确需重试时，保持 `command` 和 `input`，在外层增加 `retry: {request_id, database_id, generation}`，三个值都取自原调用结果。收到参数错误时，按对应命令修正后再调用。

## 查看调用参数

在 Pi 中用 `Ctrl+O` 展开 Collab 工具行。使用 OpenAI Responses 协议时，展开视图显示上游响应中的原始 `arguments`，参数校验失败的调用也可查看。较早的调用或未采集上游参数的协议会显示 Pi 会话记录的工具参数，并标明来源。

## 状态与投递

加入房间后，插件每 3 秒发送会话心跳。正常关窗立即结束在线状态，异常退出在最后一次心跳满 10 秒后判为离线。在线时根据 Pi 的工作回合显示空闲或工作中。

插件持久化发送时的收件名单。收到消息的会话空闲时立即启动一轮，工作中用 Pi 的 `steer` 在当前工具批次结束后送达。离线期间的待收消息在相同会话上线后按发送顺序合成一批。发件会话在 `send` 的工具结果中获得自己的发送结果。房间成员通过 `query` 查阅包括其他收件范围在内的历史。

`send` 成功返回已保存的 `message_id`。

## 计划与交接

房间说明可用作共享计划或指向已有计划。长任务可以先写好目标、分工和验收条件，再发消息请对方做其中一项。发件 AI 把重点写进 `text`，必要时附提交号、文件路径或消息 ID。需要推进时可以按需查成员状态、接着做，或把明确的下一步发给合适的成员。
