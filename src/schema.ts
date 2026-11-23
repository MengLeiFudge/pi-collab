import type { DatabaseSync } from "node:sqlite";
import { newId, requireValue } from "./protocol.ts";
import { bindSession, sessionName } from "./identity.ts";

/** 群聊持久化版本；业务连接与备份恢复只接受此版本。 */
export const schemaVersion = 4;

/** 空库一次性建立完整结构，房间与首版合同在业务事务中创建。 */
const initialSchema = `
CREATE TABLE metadata (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  database_id TEXT NOT NULL, generation TEXT NOT NULL,
  maintenance TEXT, last_backup_attempt INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE projects (id TEXT PRIMARY KEY, locator TEXT NOT NULL UNIQUE, git TEXT, root TEXT NOT NULL) STRICT;
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  current_revision TEXT NOT NULL, event_seq INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE revisions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL, event_seq INTEGER NOT NULL,
  title TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL,
  body TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(task_id, version)
) STRICT;
CREATE TABLE members (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  name TEXT NOT NULL COLLATE BINARY, model TEXT NOT NULL,
  joined_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(task_id,name)
) STRICT;
CREATE TABLE member_sessions (
  task_id TEXT NOT NULL REFERENCES tasks(id), session_id TEXT NOT NULL,
  member_id TEXT NOT NULL UNIQUE REFERENCES members(id), short_id TEXT NOT NULL,
  joined INTEGER NOT NULL DEFAULT 0 CHECK(joined IN (0,1)),
  PRIMARY KEY(task_id,session_id), UNIQUE(task_id,short_id)
) STRICT;
CREATE TABLE messages (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL CHECK(kind IN ('message','issue')),
  body TEXT NOT NULL, summary TEXT NOT NULL, author TEXT NOT NULL,
  reply_to TEXT REFERENCES messages(id), evidence TEXT NOT NULL,
  event_seq INTEGER NOT NULL, created_at TEXT NOT NULL,
  chat_no INTEGER NOT NULL CHECK(chat_no > 0),
  member_id TEXT NOT NULL REFERENCES members(id),
  reply_revision TEXT REFERENCES revisions(id),
  audience TEXT NOT NULL CHECK(json_valid(audience)),
  CHECK (reply_to IS NULL OR reply_revision IS NULL)
) STRICT;
CREATE TABLE events (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), seq INTEGER NOT NULL,
  kind TEXT NOT NULL, object_id TEXT NOT NULL, summary TEXT NOT NULL,
  author TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(task_id, seq)
) STRICT;
CREATE TABLE requests (
  task_id TEXT NOT NULL REFERENCES tasks(id), generation TEXT NOT NULL,
  client TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY(task_id, generation, client, session_id, request_id)
) STRICT;
CREATE TABLE message_recipients (
  message_id TEXT NOT NULL REFERENCES messages(id), member_id TEXT NOT NULL REFERENCES members(id),
  delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)), PRIMARY KEY(message_id,member_id)
) STRICT;
CREATE TABLE creation_requests (
  generation TEXT NOT NULL, client TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), created INTEGER NOT NULL CHECK(created IN (0,1)),
  PRIMARY KEY(generation,client,session_id,request_id)
) STRICT;
CREATE INDEX revision_sequence ON revisions(task_id, event_seq);
CREATE UNIQUE INDEX chat_sequence ON messages(task_id,chat_no);
CREATE INDEX sessions_joined ON member_sessions(session_id,joined);
CREATE INDEX pending_recipients ON message_recipients(member_id,message_id) WHERE delivered=0;
`;

/** 每个可写连接注册固定协议，写触发器拒绝不匹配的连接。 */
export function registerProtocol(db: DatabaseSync): void {
  // 库和 schema 由本工具维护；Node 尚不提供 innocuous 标记，触发器需明确允许此函数。
  db.exec("PRAGMA trusted_schema=ON");
  db.function("collab_protocol", { deterministic: true }, () => schemaVersion);
}

/** 初始化只用于明确创建的空库；调用方负责检查库为空并持有写事务。 */
export function createSchema(db: DatabaseSync): void {
  requireValue(db.isTransaction, "SCHEMA", "初始化 schema 必须在写事务内执行");
  db.exec(initialSchema);
  db.prepare("INSERT INTO metadata(singleton,database_id,generation) VALUES(1,?,?)").run(newId(), newId());
  installProtocolGuards(db);
}

/** 逐版升级结构并刷新全部写入协议；调用者负责门禁和备份。 */
export function upgradeSchema(db: DatabaseSync, fromVersion: number): void {
  requireValue(db.isTransaction, "SCHEMA", "升级必须在写事务内执行");
  if (fromVersion < 2) db.exec("ALTER TABLE members ADD COLUMN kind TEXT NOT NULL DEFAULT 'pi'");
  if (fromVersion < 3) {
    db.exec(`
      CREATE TABLE member_sessions (
        task_id TEXT NOT NULL REFERENCES tasks(id), session_id TEXT NOT NULL,
        member_id TEXT NOT NULL UNIQUE REFERENCES members(id), short_id TEXT NOT NULL,
        PRIMARY KEY(task_id,session_id), UNIQUE(task_id,short_id)
      ) STRICT;
    `);
    // 旧模型槽位只为当前持有者建立归属；已离开的历史成员不推断属于哪个会话。
    const members = db.prepare("SELECT id,task_id,owner_session,model FROM members WHERE kind='pi' AND owner_session IS NOT NULL ORDER BY updated_at DESC,id").all() as { id: string; task_id: string; owner_session: string; model: string }[];
    for (const member of members) {
      const existing = db.prepare("SELECT 1 FROM member_sessions WHERE task_id=? AND session_id=?").get(member.task_id, member.owner_session);
      if (existing) {
        db.prepare("UPDATE members SET owner_client=NULL,owner_session=NULL,lease=NULL,claimed_generation=NULL WHERE id=?").run(member.id);
        continue;
      }
      const session = bindSession(db, member.task_id, member.owner_session, member.id);
      const model = JSON.parse(member.model) as { name: string };
      db.prepare("UPDATE members SET name=? WHERE id=?").run(sessionName(model.name, session.short_id), member.id);
    }
  }
  if (fromVersion < 4) db.exec(`
    ALTER TABLE member_sessions ADD COLUMN joined INTEGER NOT NULL DEFAULT 0 CHECK(joined IN (0,1));
    UPDATE member_sessions SET joined=1 WHERE member_id IN (SELECT id FROM members WHERE owner_session IS NOT NULL);
    CREATE TABLE message_recipients (
      message_id TEXT NOT NULL REFERENCES messages(id), member_id TEXT NOT NULL REFERENCES members(id),
      delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)), PRIMARY KEY(message_id,member_id)
    ) STRICT;
    CREATE INDEX sessions_joined ON member_sessions(session_id,joined);
    CREATE INDEX pending_recipients ON message_recipients(member_id,message_id) WHERE delivered=0;
  `);
  installProtocolGuards(db);
}

function installProtocolGuards(db: DatabaseSync): void {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name: table } of tables) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(`DROP TRIGGER IF EXISTS protocol_${table}_${operation.toLowerCase()};
CREATE TRIGGER protocol_${table}_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
BEGIN SELECT CASE WHEN collab_protocol() != ${schemaVersion} THEN RAISE(ABORT,'COLLAB_PROTOCOL') END; END;`);
    }
  }
  db.exec(`PRAGMA user_version=${schemaVersion}`);
}
