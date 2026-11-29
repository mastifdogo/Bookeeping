-- The main books can be archived when everyone works in other organizations:
-- they leave everyone's list of books and nobody's session opens in them.
-- Their accounts and entries stay, as do the users' roles in them (admins of
-- the main books still run the server), and they can be brought back.
ALTER TABLE organizations ADD COLUMN archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE organizations ADD CONSTRAINT organizations_archived_main CHECK (NOT archived OR id = 1);
