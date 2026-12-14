-- 0011: search by meaning with pgvector (step 08, book lessons 19.13 to 19.16).
--
-- What this adds:
-- - the vector extension (pgvector), so Postgres can store embeddings and find
--   the nearest ones by cosine distance (<=>);
-- - policy_documents: one row per sales policy document (discounts, returns,
--   credit terms...) of a company, with a version that goes up when an admin
--   replaces it;
-- - policy_passages: one row per RULE of a document, with its line number (the
--   citation) and its embedding. One rule per passage, so a match is a rule you
--   can cite, never three rules blended (practice question 11);
-- - products.description (one plain sentence per sample product) and
--   products.description_embedding, for find_products.
--
-- Embeddings are vector(1024) because the model is bge-m3 on Workers AI, which
-- returns 1,024 numbers. The column must match the model: a vector of any other
-- length is refused on insert (practice question 8). Both sides of a search, the
-- passages and the question, must come from the SAME model.
--
-- Tenancy: the company is in every key, and both new tables get exactly the
-- row-level security of 0009 and 0010 (ENABLE + FORCE, one policy on org_id for
-- all commands and roles). Search by meaning adds no new way to see another
-- company's documents. test/rls-config.test.ts checks every org_id table on every run.
--
-- No vector index yet: at a few dozen passages per company a scan is fast and
-- exact. Step 08's last part measures with EXPLAIN and adds HNSW in its own migration.

CREATE EXTENSION IF NOT EXISTS vector;

-- --- policy documents and their passages ---------------------------------------------

CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A short, stable name for the document, used in citations, such as "discounts".
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  -- Goes up by one each time add_policy_document replaces the document.
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of who loaded it, or "embed-script" (an audit trail, not a foreign key: users live in D1).
  updated_by  text        NOT NULL CHECK (updated_by <> ''),
  PRIMARY KEY (org_id, document_id)
);

COMMENT ON TABLE public.policy_documents IS 'A company''s sales policy documents. Their rules are in policy_passages.';
COMMENT ON COLUMN public.policy_documents.document_id IS 'A short stable name, such as discounts. Citations name it with the line.';

CREATE TABLE public.policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  -- The rule's number in the document: the line a citation points at.
  line        integer      NOT NULL CHECK (line BETWEEN 1 AND 1000),
  content     text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- org_id is part of the foreign key, so a passage can't hang off another company's document.
  -- Replacing a document deletes its old passages first (add_policy_document), in one transaction.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.policy_passages IS 'One rule of a policy document per row, with its line number and its bge-m3 embedding.';
COMMENT ON COLUMN public.policy_passages.line IS 'The rule''s number in its document. With document_id, it is the citation.';
COMMENT ON COLUMN public.policy_passages.embedding IS 'bge-m3 on Workers AI (1,024 dimensions). Questions must be embedded with the same model.';

-- --- product descriptions ----------------------------------------------------------------

-- Nullable: a product added later may have no description yet, and the
-- embedding is filled in by npm run embed after the migration.
ALTER TABLE public.products
  ADD COLUMN description text CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 300),
  ADD COLUMN description_embedding vector(1024);

COMMENT ON COLUMN public.products.description IS 'One plain sentence about what the product is for. find_products searches it by meaning.';
COMMENT ON COLUMN public.products.description_embedding IS 'bge-m3 embedding of description (1,024 dimensions), filled in by npm run embed.';

-- Row-level security is forced on products (0009), so this migration sets the
-- company first, like every other script. The owner on Neon has BYPASSRLS, so the
-- UPDATE also reaches companies seeded from the demo data (same product names);
-- the check after it makes sure the demo company at least got every description.
SELECT set_config('app.tenant_id', 'demo', true);

UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('A4 Copy Paper (500 sheets)',       'A ream of 500 white A4 sheets for everyday office printing and photocopying.'),
  ('Assorted Biscuits (carton)',       'A carton of mixed packaged biscuits for office tea breaks and guests.'),
  ('Ballpoint Pens (box of 50)',       'A box of 50 blue ballpoint pens for writing and signing documents.'),
  ('Bubble Wrap Roll 50m',             'A 50-metre roll of air-cushion wrap that protects fragile goods during shipping.'),
  ('Calculator 12-digit',              'A desktop calculator with a 12-digit display for invoices and quick sums.'),
  ('Corrugated Box Medium',            'A medium cardboard shipping carton for packing and posting orders.'),
  ('Floor Cleaner 5L',                 'A 5-litre can of liquid floor cleaner for mopping shops, offices and warehouses.'),
  ('Garbage Bags Large (pack of 30)',  'A pack of 30 large bin liners for collecting rubbish and waste.'),
  ('Green Tea (100 bags)',             'A box of 100 green tea bags for the office pantry.'),
  ('Hand Wash 500ml',                  'A 500 ml pump bottle of liquid hand soap for washrooms and kitchens.'),
  ('Instant Coffee 200g',              'A 200 g jar of instant coffee granules for hot drinks at work.'),
  ('Label Printer',                    'A small thermal printer for printing barcode, address and shelf labels.'),
  ('Lever Arch File',                  'A hard-backed lever arch binder for filing and archiving paper records.'),
  ('Microfibre Cloths (pack of 10)',   'A pack of 10 reusable microfibre cloths for dusting and wiping surfaces.'),
  ('Mineral Water 1.5L (case of 6)',   'A case of six 1.5-litre bottles of drinking water.'),
  ('Packing Tape 48mm',                'A 48 mm roll of clear adhesive tape for sealing cartons.'),
  ('Salted Nuts 500g',                 'A 500 g pack of roasted salted nuts as a snack.'),
  ('Shipping Labels (roll of 500)',    'A roll of 500 self-adhesive labels for addressing parcels.'),
  ('Stapler',                          'A desktop stapler for fastening sheets of paper together.'),
  ('Staples Box',                      'A box of standard staples to refill desktop staplers.'),
  ('Stretch Film 18in',                'An 18-inch roll of stretch wrap film for securing goods on pallets.'),
  ('Tea Whitener 1kg',                 'A 1 kg pack of powdered creamer for whitening tea and coffee.'),
  ('USB Flash Drive 64GB',             'A 64 GB USB memory stick for storing and moving files.'),
  ('Whiteboard Markers (set of 4)',    'A set of four dry-erase markers in different colours for whiteboards.'),
  ('Wireless Mouse',                   'A cordless computer mouse with a USB receiver.')
) AS d (name, description)
WHERE p.name = d.name;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.products WHERE org_id = 'demo' AND description IS NULL) THEN
    RAISE EXCEPTION 'A demo product has no description: add it to the list in 0011.';
  END IF;
END
$$;

-- --- row-level security, exactly as in 0009 and 0010 -------------------------------------

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- --- the connector's rights (least privilege, as in 0008 and 0010) -----------------------

-- search_sales_policy reads passages. add_policy_document (admins only, checked in
-- the Worker) replaces a document: it bumps the document's version (INSERT ... ON
-- CONFLICT DO UPDATE), deletes the old passages and inserts the new ones, all in
-- one transaction. Documents are never deleted by the Worker.
GRANT SELECT, INSERT, UPDATE ON public.policy_documents TO step06_app;
GRANT SELECT, INSERT, DELETE ON public.policy_passages TO step06_app;
-- products: still read-only to the Worker. Its embeddings are written by npm run embed, as the owner.

-- Row-level security doesn't apply to TRUNCATE, so nobody gets it (as in 0008).
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, step06_app, CURRENT_USER;

-- 0008 took EXECUTE on functions away from PUBLIC, now and for anything created
-- later, so the connector runs no function it wasn't given by name. The vector
-- type's own functions (cosine distance behind <=>, its input and output, its
-- dimension check) are new functions, so the connector gets exactly those: every
-- function that belongs to the vector extension. None of them is SECURITY DEFINER
-- (test/rls-config.test.ts checks that no function the connector can run is).
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
    FROM pg_depend d
    JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
    JOIN pg_proc p ON p.oid = d.objid AND d.classid = 'pg_proc'::regclass
    WHERE e.extname = 'vector' AND d.deptype = 'e'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO step06_app', f);
  END LOOP;
END
$$;
