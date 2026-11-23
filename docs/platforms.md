# 平台与数据目录

Pi 扩展通过 Node 子进程读写 SQLite。Node 启动的 Pi 使用自身 Node。Bun 或单文件发行版可用 `COLLAB_NODE` 指定兼容 Node 的绝对路径。

协作数据放在本机文件系统。使用同一数据目录的 Pi 会话共享房间和消息。网络共享、同步盘以及 Windows 和 WSL 同时打开同一个 SQLite 库都超出支持范围。

协作板用仓库的公共 Git 目录识别项目，同一个仓库的工作树能归到同一个项目。非 Git 项目按其目录识别。原生 Windows 和 WSL 的 Windows 盘仓库用 `git.exe` 定位项目，可通过 PATH 或安装默认路径找到。

心跳按会话和运行实例单独记录。目录通知表示有已提交变化，消息正文和投递记录从 SQLite 读取。数据库备份及升级见[数据库维护](maintenance.md)。
