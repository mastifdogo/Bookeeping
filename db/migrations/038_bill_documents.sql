-- Vendors' bills get a kind of document of their own (the Bills tab under
-- Documents, filed in bills/<year>/), apart from invoices (customers'
-- invoices, a sales module's). Documents already attached to a bill move
-- there when the bill is next saved, or when their kind is changed.
ALTER TABLE documents DROP CONSTRAINT documents_kind;
ALTER TABLE documents ADD CONSTRAINT documents_kind CHECK (kind IN ('receipt', 'bill', 'statement', 'invoice', 'other'));
CREATE INDEX bills_document_idx ON bills (document_id) WHERE document_id IS NOT NULL;
