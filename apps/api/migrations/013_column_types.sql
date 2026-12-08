-- System columns (auto-number, created/modified by and date) and the options that go with richer column types.
ALTER TABLE sheet_columns DROP CONSTRAINT sheet_columns_type_check;
ALTER TABLE sheet_columns ADD CONSTRAINT sheet_columns_type_check CHECK (type IN
  ('text','number','date','checkbox','dropdown','contact','percent','formula','autoNumber','createdBy','createdAt','modifiedBy','modifiedAt'));

-- Auto-number: every row gets the next number of its sheet when it is inserted. Numbers are never reused.
ALTER TABLE sheets ADD COLUMN row_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE sheet_rows ADD COLUMN seq BIGINT;

WITH numbered AS (SELECT id, ROW_NUMBER() OVER (PARTITION BY sheet_id ORDER BY created_at, id) AS n FROM sheet_rows)
UPDATE sheet_rows r SET seq = numbered.n FROM numbered WHERE numbered.id = r.id;
UPDATE sheets s SET row_seq = COALESCE((SELECT MAX(seq) FROM sheet_rows r WHERE r.sheet_id = s.id), 0);

CREATE FUNCTION assign_row_seq() RETURNS trigger AS $$
BEGIN
  IF NEW.seq IS NULL THEN
    UPDATE sheets SET row_seq = row_seq + 1 WHERE id = NEW.sheet_id RETURNING row_seq INTO NEW.seq;
  ELSE
    UPDATE sheets SET row_seq = GREATEST(row_seq, NEW.seq) WHERE id = NEW.sheet_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_assign_row_seq BEFORE INSERT ON sheet_rows FOR EACH ROW EXECUTE FUNCTION assign_row_seq();
