-- Use the same insert first as A (must fail), then as B (must succeed). Each accepted
-- row becomes the next probe's parent, with no duplicate attempt or ready artifact.
DO $$
DECLARE
  a constant uuid := '00000000-0000-7000-8000-00000000000a';
  b constant uuid := '00000000-0000-7000-8000-00000000000b';
  job uuid := gen_random_uuid(); upload uuid := gen_random_uuid(); artifact uuid := gen_random_uuid();
  tenant uuid; target text; upload_deadline timestamptz;
BEGIN
  FOREACH target IN ARRAY ARRAY['job','upload','artifact'] LOOP
    upload_deadline := clock_timestamp() + interval '5 seconds';
    FOREACH tenant IN ARRAY ARRAY[a,b] LOOP
      PERFORM set_config('app.clinic_id',tenant::text,true);
      BEGIN
        CASE target
          WHEN 'job' THEN
            INSERT INTO invoice_pdf_jobs(clinic_id,id,invoice_id,invoice_version,render_revision,
              clinic_slot,created_at,updated_at)
              VALUES(b,job,'00000000-0000-7000-8000-0000000004b4',1,'v2:1:1:1',2,now(),now());
          WHEN 'upload' THEN
            INSERT INTO invoice_pdf_upload_attempts(clinic_id,id,job_id,attempt,fence,state,
              storage_key,upload_deadline_at,created_at,updated_at)
              VALUES(b,upload,job,1,1,'allocated','clinic/'||b||'/invoice-pdfs/'||job||'/'||upload,
                upload_deadline,now(),now());
          WHEN 'artifact' THEN
            INSERT INTO invoice_pdf_artifacts(clinic_id,id,job_id,upload_id,state,cipher_key_version,
              byte_length,published_at,expires_at)
              VALUES(b,artifact,job,upload,'ready',1,1,now(),now()+interval '24 hours');
        END CASE;
        IF tenant=a THEN RAISE EXCEPTION 'ISO-01: inserted % for another clinic',target; END IF;
      EXCEPTION
        WHEN insufficient_privilege THEN IF tenant=b THEN RAISE; END IF;
        -- BEFORE triggers run with the caller's visibility and can reject a hidden parent first.
        WHEN raise_exception THEN
          IF tenant=b OR NOT ((target='upload' AND SQLERRM='pdf_upload_fence')
            OR (target='artifact' AND SQLERRM='pdf_artifact_upload')) THEN RAISE; END IF;
      END;
    END LOOP;
    IF target='job' THEN
      UPDATE invoice_pdf_jobs SET status='running',attempt=1,fence=1,lease_token=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '20 seconds',deadline_at=clock_timestamp()+interval '40 seconds'
        WHERE clinic_id=b AND id=job;
      IF NOT FOUND THEN RAISE EXCEPTION 'ISO-01: missing control job'; END IF;
    END IF;
  END LOOP;
  PERFORM set_config('app.clinic_id',a::text,true);
END $$;
