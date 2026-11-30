-- Bills (vendors' invoices) as records of their own, for Ledger's Bills page
-- and for modules. A bill is one journal entry: its expense (or other)
-- lines debited and the vendor's own account under accounts payable
-- credited. Its lines live in that entry, not here. Payments are entries
-- linked to it as payments (migration 035), so a bill can be paid in parts.
-- Voiding reverses the entry; it is refused while payments count.
CREATE TABLE bills (
    id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity_id     BIGINT      NOT NULL REFERENCES entities (id),
    -- The vendor's own number for it ('' when it has none).
    number        TEXT        NOT NULL DEFAULT '' CHECK (length(number) <= 100),
    bill_date     DATE        NOT NULL,
    due_date      DATE        CHECK (due_date IS NULL OR due_date >= bill_date),
    currency      CHAR(3)     NOT NULL REFERENCES currencies (code),
    memo          TEXT        NOT NULL DEFAULT '' CHECK (length(memo) <= 2000),
    -- The bill itself (a PDF or picture under Documents).
    document_id   BIGINT      REFERENCES documents (id) ON DELETE SET NULL,
    -- The entry it is posted as; NULL only if root mode deleted that entry.
    entry_id      BIGINT      UNIQUE REFERENCES journal_entries (id) ON DELETE SET NULL,
    void_entry_id BIGINT      REFERENCES journal_entries (id) ON DELETE SET NULL,
    voided_at     TIMESTAMPTZ,
    voided_by     BIGINT      REFERENCES users (id) ON DELETE SET NULL,
    void_reason   TEXT        NOT NULL DEFAULT '' CHECK (length(void_reason) <= 500),
    -- The module that made it (NULL: a person on the Bills page or the API).
    module_id     TEXT,
    created_by    BIGINT      REFERENCES users (id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX bills_entity_idx ON bills (entity_id, bill_date DESC);
CREATE INDEX bills_date_idx ON bills (bill_date DESC, id DESC);
-- One bill per vendor and number (voided ones aside): the same bill isn't entered twice.
CREATE UNIQUE INDEX bills_number_idx ON bills (entity_id, lower(number)) WHERE number <> '' AND voided_at IS NULL;
