CREATE INDEX IF NOT EXISTS idx_entries_space_folder ON entries(space_id, folder_id);
CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id);
CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag_id);

-- 老库的新增列必须带非空默认值，SQLite 无法同时为该列追加外键。
CREATE TRIGGER IF NOT EXISTS space_not_empty BEFORE DELETE ON spaces
WHEN EXISTS (SELECT 1 FROM entries WHERE space_id=OLD.id)
  OR EXISTS (SELECT 1 FROM folders WHERE space_id=OLD.id)
  OR EXISTS (SELECT 1 FROM tags WHERE space_id=OLD.id)
BEGIN SELECT RAISE(ABORT, '空间非空'); END;

CREATE TRIGGER IF NOT EXISTS tag_space_insert BEFORE INSERT ON tags
WHEN NOT EXISTS (SELECT 1 FROM spaces WHERE id=NEW.space_id)
BEGIN SELECT RAISE(ABORT, '空间不存在'); END;

CREATE TRIGGER IF NOT EXISTS tag_space_update BEFORE UPDATE OF space_id ON tags
WHEN NEW.space_id<>OLD.space_id
BEGIN SELECT RAISE(ABORT, '标签不能跨空间移动'); END;

-- 最多两级祖先。移动整棵子树时还须检查子孙的最终深度。
CREATE TRIGGER IF NOT EXISTS folder_space_insert AFTER INSERT ON folders
WHEN NOT EXISTS (SELECT 1 FROM spaces WHERE id=NEW.space_id)
  OR (NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM folders p LEFT JOIN folders g ON g.id=p.parent_id
    WHERE p.id=NEW.parent_id AND p.space_id=NEW.space_id AND g.parent_id IS NULL
  ))
BEGIN SELECT RAISE(ABORT, '父文件夹无效或超过三级'); END;

CREATE TRIGGER IF NOT EXISTS folder_space_update AFTER UPDATE OF space_id,parent_id ON folders
WHEN NEW.space_id<>OLD.space_id
  OR (NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM folders WHERE id=NEW.parent_id AND space_id=NEW.space_id
  ))
  OR EXISTS (
    SELECT 1 FROM folders a JOIN folders b ON b.parent_id=a.id
    JOIN folders c ON c.parent_id=b.id JOIN folders d ON d.parent_id=c.id
    WHERE NEW.id IN (b.id,c.id,d.id)
  )
BEGIN SELECT RAISE(ABORT, '不能循环嵌套、跨空间或超过三级'); END;

CREATE TRIGGER IF NOT EXISTS entry_space_insert BEFORE INSERT ON entries
WHEN NOT EXISTS (SELECT 1 FROM spaces WHERE id=NEW.space_id)
  OR (NEW.folder_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM folders WHERE id=NEW.folder_id AND space_id=NEW.space_id
  ))
BEGIN SELECT RAISE(ABORT, '空间或文件夹无效'); END;

CREATE TRIGGER IF NOT EXISTS entry_space_update BEFORE UPDATE OF space_id,folder_id ON entries
WHEN NOT EXISTS (SELECT 1 FROM spaces WHERE id=NEW.space_id)
  OR (NEW.folder_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM folders WHERE id=NEW.folder_id AND space_id=NEW.space_id
  ))
BEGIN SELECT RAISE(ABORT, '空间或文件夹无效'); END;

CREATE TRIGGER IF NOT EXISTS clear_old_tags AFTER UPDATE OF space_id ON entries
WHEN NEW.space_id<>OLD.space_id
BEGIN DELETE FROM entry_tags WHERE entry_id=NEW.id; END;

CREATE TRIGGER IF NOT EXISTS entry_tag_space BEFORE INSERT ON entry_tags
WHEN NOT EXISTS (
  SELECT 1 FROM entries e JOIN tags t ON t.space_id=e.space_id
  WHERE e.id=NEW.entry_id AND t.id=NEW.tag_id
)
BEGIN SELECT RAISE(ABORT, '标签不属于当前空间'); END;
