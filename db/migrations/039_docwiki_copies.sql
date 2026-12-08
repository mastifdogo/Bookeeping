-- Documents copied to DocWiki, the self-hosted document archive (docwiki.ts).
-- One row per document Ledger has dealt with: copied (with DocWiki's id for
-- it), skipped (a kind of file DocWiki doesn't take, or too large), or failed
-- (tried again on later runs, a few times). Documents without a row are
-- waiting to be copied. Deleting a document here leaves DocWiki's copy alone.
CREATE TABLE docwiki_copies (
    document_id bigint PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
    status      text NOT NULL,
    docwiki_id  bigint,
    duplicate   boolean NOT NULL DEFAULT false,
    detail      text NOT NULL DEFAULT '',
    attempts    integer NOT NULL DEFAULT 1,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT docwiki_copies_status CHECK (status IN ('copied', 'skipped', 'failed')),
    CONSTRAINT docwiki_copies_id CHECK ((status = 'copied') = (docwiki_id IS NOT NULL)),
    CONSTRAINT docwiki_copies_detail CHECK (length(detail) <= 500)
);
