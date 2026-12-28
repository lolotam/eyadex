-- Run before mutations.sql resets eyadex_app. Column grants protect tenant identity,
-- and only the dispatcher can request removal of eligible evidence through the purge.
DO $$
DECLARE t text; col text; n bigint; b uuid := '00000000-0000-7000-8000-00000000000b';
BEGIN
  FOREACH t IN ARRAY ARRAY['invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts'] LOOP
    col := CASE WHEN t='invoice_pdf_jobs' THEN 'status' ELSE 'state' END;
    EXECUTE format('UPDATE %I SET %I=%I WHERE clinic_id=$1',t,col,col) USING b;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n <> 0 THEN RAISE EXCEPTION 'ISO-01: % updated another clinic',t; END IF;

    BEGIN
      EXECUTE format('UPDATE %I SET clinic_id=$1',t) USING b;
      RAISE EXCEPTION 'ISO-01: % allows moving rows across clinics',t;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN
      EXECUTE format('DELETE FROM %I',t);
      RAISE EXCEPTION 'ISO-01: % allows direct deletion',t;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
END $$;
