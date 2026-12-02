CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE,
 password_hash TEXT NOT NULL, public_key TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_username_nocase ON users(username COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS devices (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
 token_hash TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 last_seen TEXT, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS connection_requests (
 id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES users(id),
 receiver_id TEXT NOT NULL REFERENCES users(id),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected','cancelled')),
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, responded_at TEXT, CHECK(sender_id <> receiver_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_request ON connection_requests(min(sender_id,receiver_id),max(sender_id,receiver_id)) WHERE status='pending';
CREATE TABLE IF NOT EXISTS connections (
 user_id TEXT NOT NULL REFERENCES users(id), connected_user_id TEXT NOT NULL REFERENCES users(id),
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,connected_user_id), CHECK(user_id <> connected_user_id)
);
CREATE TABLE IF NOT EXISTS blocked_users (
 user_id TEXT NOT NULL REFERENCES users(id), blocked_user_id TEXT NOT NULL REFERENCES users(id),
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,blocked_user_id), CHECK(user_id <> blocked_user_id)
);
CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS conversation_members (
 conversation_id TEXT NOT NULL REFERENCES conversations(id), user_id TEXT NOT NULL REFERENCES users(id),
 joined_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(conversation_id,user_id)
);
CREATE TABLE IF NOT EXISTS messages (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
 sender_id TEXT NOT NULL REFERENCES users(id), ciphertext TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
 id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id), endpoint TEXT NOT NULL UNIQUE,
 p256dh TEXT NOT NULL, auth TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id,created_at);
CREATE INDEX IF NOT EXISTS idx_members_user ON conversation_members(user_id);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_push_device ON push_subscriptions(device_id);
CREATE INDEX IF NOT EXISTS idx_requests_receiver ON connection_requests(receiver_id,status);

-- Additive v0.2.0 schema. Reapplying preserves production data.
CREATE TABLE IF NOT EXISTS rate_limits (
 key TEXT PRIMARY KEY, expires INTEGER NOT NULL, hits INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires);

-- Create chat membership for approved connections from the previous API.
INSERT OR IGNORE INTO conversations(id)
 SELECT min(user_id,connected_user_id)||':'||max(user_id,connected_user_id) FROM connections;
INSERT OR IGNORE INTO conversation_members(conversation_id,user_id)
 SELECT converse.id,c.user_id FROM connections c JOIN conversations converse
 ON converse.id=min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id);
INSERT OR IGNORE INTO conversation_members(conversation_id,user_id)
 SELECT converse.id,c.connected_user_id FROM connections c JOIN conversations converse
 ON converse.id=min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id);

CREATE TABLE IF NOT EXISTS admin_sessions (
 token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_reads (
 id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
 viewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_preferences (
 conversation_id TEXT NOT NULL REFERENCES conversations(id),
 user_id TEXT NOT NULL REFERENCES users(id),
 mute TEXT NOT NULL DEFAULT 'off' CHECK (mute IN ('off','public','private')),
 typing_until INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(conversation_id,user_id)
);
CREATE TABLE IF NOT EXISTS message_photos (
 message_id TEXT PRIMARY KEY REFERENCES messages(id),
 iv BLOB NOT NULL, encrypted BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_receipts (
 conversation_id TEXT NOT NULL REFERENCES conversations(id),
 user_id TEXT NOT NULL REFERENCES users(id),
 delivered INTEGER NOT NULL DEFAULT 0,
 read_cursor INTEGER NOT NULL DEFAULT 0 CHECK(read_cursor<=delivered),
 PRIMARY KEY(conversation_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_sender ON messages(conversation_id,sender_id);

-- Each advancing read cursor records the first read time for that range.
CREATE TABLE IF NOT EXISTS chat_read_events (
 conversation_id TEXT NOT NULL,
 user_id TEXT NOT NULL,
 through_cursor INTEGER NOT NULL,
 after_cursor INTEGER NOT NULL,
 read_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(conversation_id,user_id,through_cursor),
 FOREIGN KEY(conversation_id,user_id) REFERENCES chat_receipts(conversation_id,user_id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS chat_read_first
AFTER INSERT ON chat_receipts WHEN NEW.read_cursor>0
BEGIN
 INSERT INTO chat_read_events(conversation_id,user_id,through_cursor,after_cursor)
 VALUES(NEW.conversation_id,NEW.user_id,NEW.read_cursor,0);
END;
CREATE TRIGGER IF NOT EXISTS chat_read_advance
AFTER UPDATE OF read_cursor ON chat_receipts WHEN NEW.read_cursor>OLD.read_cursor
BEGIN
 INSERT INTO chat_read_events(conversation_id,user_id,through_cursor,after_cursor)
 VALUES(NEW.conversation_id,NEW.user_id,NEW.read_cursor,OLD.read_cursor);
END;

-- Record notifications in the same transaction that stores the message.
CREATE TABLE IF NOT EXISTS push_outbox (
 id TEXT PRIMARY KEY,
 message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
 subscription_id TEXT NOT NULL,
 recipient_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 origin TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 due_at INTEGER NOT NULL DEFAULT (unixepoch()),
 attempts INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','failed','skipped')),
 provider_status INTEGER
);
CREATE INDEX IF NOT EXISTS idx_push_outbox_due ON push_outbox(state,due_at);
CREATE INDEX IF NOT EXISTS idx_push_outbox_device ON push_outbox(device_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_outbox_message ON push_outbox(message_id);
CREATE TRIGGER IF NOT EXISTS enqueue_message_push
AFTER INSERT ON messages
BEGIN
 INSERT INTO push_outbox(id,message_id,subscription_id,recipient_id,device_id)
 SELECT NEW.id||':'||p.id,NEW.id,p.id,d.user_id,d.id
 FROM conversation_members cm
 JOIN connections c ON c.user_id=cm.user_id AND c.connected_user_id=NEW.sender_id
 JOIN devices d ON d.user_id=cm.user_id
 JOIN push_subscriptions p ON p.device_id=d.id
 WHERE cm.conversation_id=NEW.conversation_id AND cm.user_id<>NEW.sender_id
 AND p.enabled=1 AND d.revoked_at IS NULL AND d.created_at>datetime('now','-30 days')
 AND NOT EXISTS (SELECT 1 FROM chat_preferences cp WHERE cp.conversation_id=NEW.conversation_id
   AND cp.user_id=cm.user_id AND cp.mute<>'off')
 ORDER BY p.created_at DESC LIMIT 20;
END;

-- Move existing names into one global namespace without changing account IDs.
CREATE TABLE IF NOT EXISTS account_names (
 user_id TEXT PRIMARY KEY REFERENCES users(id),
 username TEXT NOT NULL COLLATE NOCASE UNIQUE
);
CREATE TABLE IF NOT EXISTS hidden_messages (
 message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id),
 PRIMARY KEY(message_id,user_id)
);
CREATE TABLE IF NOT EXISTS deleted_messages (
 message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS erase_deleted_message
AFTER INSERT ON deleted_messages
BEGIN
 UPDATE messages SET ciphertext='' WHERE id=NEW.message_id;
 DELETE FROM message_photos WHERE message_id=NEW.message_id;
 DELETE FROM push_outbox WHERE message_id=NEW.message_id AND state='pending';
END;

CREATE TABLE IF NOT EXISTS account_display_names (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 display_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS message_locations (
 message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
 latitude REAL NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude REAL NOT NULL CHECK(longitude BETWEEN -180 AND 180)
);
CREATE TABLE IF NOT EXISTS message_audio (
 message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
 iv BLOB NOT NULL, encrypted BLOB NOT NULL, mime TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS erase_message_attachments
AFTER INSERT ON deleted_messages
BEGIN
 DELETE FROM message_audio WHERE message_id=NEW.message_id;
 DELETE FROM message_locations WHERE message_id=NEW.message_id;
END;
