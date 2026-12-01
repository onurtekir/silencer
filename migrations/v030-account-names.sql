-- Apply after schema.sql on a database that previously used groups.
INSERT OR IGNORE INTO account_names(user_id,username)
 SELECT u.id,coalesce(p.username,u.username)
 FROM users u LEFT JOIN group_profiles p ON p.user_id=u.id
 WHERE NOT EXISTS (SELECT 1 FROM account_names n WHERE n.user_id=u.id)
 ORDER BY u.created_at,u.id;

WITH RECURSIVE candidates(user_id,base,suffix,username) AS (
 SELECT id,'migrated-'||rowid,0,'migrated-'||rowid FROM users
 WHERE NOT EXISTS (SELECT 1 FROM account_names n WHERE n.user_id=users.id)
 UNION ALL
 SELECT user_id,base,suffix+1,base||'.'||(suffix+1) FROM candidates
 WHERE EXISTS (SELECT 1 FROM account_names n WHERE n.username=candidates.username)
)
INSERT INTO account_names(user_id,username)
 SELECT user_id,username FROM candidates
 WHERE NOT EXISTS (SELECT 1 FROM account_names n WHERE n.username=candidates.username);
