-- The local /uploads route looks a public file up by its path as it reads it back from a request:
-- `a//b`, `./a/b` and `a/x/../b` arrive as `a/b`. Older rows can hold such a spelling, so they are
-- rewritten to it once, by the same rules: empty and `.` segments go, `..` removes the segment
-- before it. A key that would leave the storage root is left alone; the route never serves it. So is
-- an absolute key (`/data/uploads/a.png`): the provider reads it as that absolute path, and without
-- the storage root this migration cannot make it relative. The file on disk is the same, and `url`
-- is left alone: its address still works.
DO $$
DECLARE
  row_to_fix record;
  segment text;
  canonical text[];
BEGIN
  FOR row_to_fix IN
    SELECT "id", "providerFileId" AS key
    FROM "StoredFile"
    WHERE "provider" = 'LOCAL'
      AND "providerFileId" NOT LIKE '/%'
      AND ("providerFileId" ~ '//' OR "providerFileId" ~ '(^|/)\.\.?(/|$)')
  LOOP
    canonical := ARRAY[]::text[];
    FOREACH segment IN ARRAY string_to_array(row_to_fix.key, '/') LOOP
      IF segment = '' OR segment = '.' THEN
        CONTINUE;
      ELSIF segment = '..' THEN
        IF cardinality(canonical) = 0 THEN
          canonical := NULL;
          EXIT;
        END IF;
        canonical := canonical[1:cardinality(canonical) - 1];
      ELSE
        canonical := canonical || segment;
      END IF;
    END LOOP;

    IF cardinality(canonical) > 0 THEN
      UPDATE "StoredFile" SET "providerFileId" = array_to_string(canonical, '/') WHERE "id" = row_to_fix."id";
    END IF;
  END LOOP;
END $$;
