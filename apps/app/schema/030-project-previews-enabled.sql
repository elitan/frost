ALTER TABLE projects ADD COLUMN previews_enabled INTEGER NOT NULL DEFAULT 1 CHECK (previews_enabled IN (0, 1));
