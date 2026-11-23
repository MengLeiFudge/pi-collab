# 数据库维护

SQLite 保存房间、成员、共享计划、消息和投递记录。数据放在 `PI_CODING_AGENT_DIR` 下的 `collab/`，根目录默认为 `~/.pi/agent`。插件会在有写入且距离上次备份达到一天时尝试备份。普通备份轮换保留七份。

| 场景 | 实际执行的命令或工具调用 | AI 可以执行的功能 |
| --- | --- | --- |
| 查看备份 | `pi-collab maintain backups --json '{}'` | 查看备份清单和当前维护状态 |
| 手动备份 | `pi-collab maintain backup --json '{}'` | 升级或维护之前留一份当前库的备份 |
| 恢复 | `pi-collab maintain restore --input restore.json`，文件包含 `backup_id` | 恢复选定的整库备份。恢复前先保留当前库的备份 |
| 接续维护 | `pi-collab maintain recover --json '{}'` | 确认原维护进程已退出后，接续或解除中断留下的维护状态 |
| 升级旧库 | `pi-collab maintain migrate --json '{}'` | 先备份，再将旧结构升级到当前版本 |

在插件目录也可用 `node dist/cli.js` 作为命令入口。升级旧版本的步骤见[数据库迁移](migration.md)。
