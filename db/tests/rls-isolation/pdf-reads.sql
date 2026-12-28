-- ISO-01 under eyadex_app. Each clinic has exactly one fixture per table.
DO $$
DECLARE
  t text; tenant text; visible bigint; own bigint;
  a constant text := '00000000-0000-7000-8000-00000000000a';
  b constant text := '00000000-0000-7000-8000-00000000000b';
BEGIN
  FOREACH tenant IN ARRAY ARRAY[a,b,''] LOOP
    PERFORM set_config('app.clinic_id',tenant,true);
    FOREACH t IN ARRAY ARRAY['invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts'] LOOP
      EXECUTE format('SELECT count(*), count(*) FILTER (WHERE clinic_id = $1) FROM %I',t)
        INTO visible,own USING NULLIF(tenant,'')::uuid;
      IF visible <> own OR own <> (CASE WHEN tenant='' THEN 0 ELSE 1 END) THEN
        RAISE EXCEPTION 'ISO-01: % shows % rows, % own, for context "%"',t,visible,own,tenant;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.clinic_id',a,true);
END $$;
