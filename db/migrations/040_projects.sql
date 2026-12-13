-- Projects: a piece of work, usually for one customer. One list shared by
-- Ledger and every module (ctx.projects), like customers and vendors: the
-- invoicing module bills it, the time-tracking module logs hours to it, and
-- each keeps only the project's id. Projects are closed, never deleted.
CREATE TABLE projects (
    id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
    -- The customer it is for; NULL for internal work.
    entity_id  BIGINT      REFERENCES entities (id),
    -- A short code people know it by (a job number), '' when it has none.
    code       TEXT        NOT NULL DEFAULT '' CHECK (length(code) <= 50),
    notes      TEXT        NOT NULL DEFAULT '' CHECK (length(notes) <= 5000),
    status     TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    -- The module that added it ('' when a person did, on the Projects page).
    module_id  TEXT        NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A customer's projects have different names (any capitals); so do internal ones.
CREATE UNIQUE INDEX projects_name_unique ON projects (COALESCE(entity_id, 0), lower(btrim(name)));
CREATE INDEX projects_entity_idx ON projects (entity_id) WHERE entity_id IS NOT NULL;
