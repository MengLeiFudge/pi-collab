---
name: collab-workflow
description: Use for coordinating work across local Pi sessions with short directed messages and a shared room plan.
---

# 本机 Pi 协作

常用调用见[插件 README](../../README.md)和[工具调用](../../docs/collab.md)。

- 房间明确时用 `join`，`input` 只填目标房间的 `task_id`。需要分清同名主题时，先查项目和房间详情。
- 多人分工时，可把目标、约束和验收标准放到共享计划。定向交接写清对方接下来做什么，必要时带提交号或文件引用。
- 收尾时按已知任务继续做能推进的事。需要别人接续时，发给具体会话。需要找人时可按需查会话状态。
- 写入结果不确定时，按[新操作与重试](../../docs/collab.md#新操作与重试)核对原请求。数据备份、恢复和升级见[数据库维护](../../docs/maintenance.md)。
