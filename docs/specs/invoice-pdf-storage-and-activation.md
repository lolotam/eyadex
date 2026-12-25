# Invoice PDF storage and activation — operation proposal

Status: prepared on 2026-12-24 from `main` `4e8aaf79`, **not executed and not operationally approved**. It turns the deferred gates of the P4b-3 plan into steps an operator can run. Every step that touches a bucket, a deployment setting, a secret or a switch is a separate owner approval. Names only: no credential, key or access URL belongs in this document, in a command output or in the repository. It follows the shape of the finance export proposal (`finance-f3-export-staging-plan.md`).

## 1. The gates, in order

| #   | Gate                                        | Evidence that closes it                                                   | Runbook                                 |
| --- | ------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------- |
| 1   | Code complete and disabled                  | P5 merged with its independent review; #198 closed; #211 and #193 decided | `docs/superpowers/plans/`, `roadmap.md` |
| 2   | Proof scripts portable                      | #198 merged; the ledger proofs pass on Linux and Windows                  | —                                       |
| 3   | Production migrations `0077`, `0078` (#197) | Rehearsal numbers, backup and restore receipt, applied status             | `production-migration-lock-plan.md`     |
| 4   | Private storage                             | Section 3 proofs recorded with synthetic keys                             | Section 3                               |
| 5   | Logo immutability                           | Section 3.4 proof 7                                                       | Section 3                               |
| 6   | Conditional write and definitive absence    | Section 3.4 proofs 5 and 6                                                | Section 3                               |
| 7   | Stop grace above 90 s                       | Section 4 read-back on staging, then production                           | Section 4                               |
| 8   | Staging exercise with synthetic data        | Section 5 checklist, every line answered                                  | Section 5                               |
| 9   | Web states                                  | Lovable's card reviewed and checked in Arabic and English at 390 and 1440 | P5 plan, web section                    |
| 10  | Activation                                  | Section 6, a separate decision for production                             | Section 6                               |

No gate is lifted by another one passing. `INVOICE_PDFS_ENABLED=false` stays the default everywhere until gate 10.

## 2. What runs where once enabled

- The worker claims a job, reads the clinic logo, renders, seals the file and writes one object to the invoice PDF bucket. The object key is `clinic/<clinic uuid>/invoice-pdfs/<job uuid>/<upload uuid>` (`apps/worker/src/invoice-pdfs/domain/pdf-artifact.ts`); the plaintext is at most 5,242,880 bytes; the logo at most 1,048,576 bytes.
- Every object is written with `IfNoneMatch: "*"` and the tag `eyadex-kind=invoice-pdf` (`apps/worker/src/shared/blob/s3-pdf-blobs.ts`). A second write of the same key is refused by the store.
- Before the first claim the worker reads the bucket's versioning state and refuses to start unless the bucket was never versioned (`verifyBucket`). `NoSuchBucket` is a misconfiguration, never an absent object.
- The logo is read from the medical bucket under `clinic/<clinic uuid>/logo/<uuid>` by a second identity that can only read.
- Variable names (`.env.example`): `INVOICE_PDFS_ENABLED`, `INVOICE_PDF_RENDERER_REVISION`, `INVOICE_PDF_BLOB_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY,SECRET_KEY}`, `INVOICE_PDF_LOGO_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY,SECRET_KEY}`, and the existing `MEDICAL_MASTER_KEY_V<n>` / `MEDICAL_KEY_VERSION` ring. The worker refuses one access key for both identities, and the same origin and bucket for both.
- The API reads nothing from storage until the P5 download slice lands; its reader identity (section 3.2) is then a third principal.

## 3. Storage (gate 4, 5, 6)

### 3.1 Bucket and principals

One new private bucket per environment, PDF-only, with a fresh name that carries its creation date, for example `eyadex-invoice-pdfs-staging-20261224`. If the name exists, stop and choose a fresh one: never reuse or suspend a formerly versioned bucket. Never enable versioning or Object Lock. Block anonymous access. Principals:

| Principal                       | Used by                              | Rights                                                                 |
| ------------------------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| `<env>-invoice-pdf-worker`      | the worker                           | write, read and delete PDF objects; read the bucket's versioning state |
| `<env>-invoice-pdf-logo-reader` | the worker                           | read `clinic/*/logo/*` in the medical bucket only                      |
| `<env>-invoice-pdf-api-reader`  | the API, after the P5 download slice | read PDF objects; read the bucket's versioning state                   |

No principal gets listing, bucket administration or the right to change versioning. No medical write principal is reused.

### 3.2 Policies

Worker (replace the bucket name only):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketVersioning"],
      "Resource": ["arn:aws:s3:::<invoice pdf bucket>"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:PutObjectTagging"],
      "Resource": ["arn:aws:s3:::<invoice pdf bucket>/clinic/*/invoice-pdfs/*"]
    }
  ]
}
```

Logo reader: `s3:GetObject` on `arn:aws:s3:::<medical bucket>/clinic/*/logo/*`, and nothing else. API reader: the first statement of the worker policy, and `s3:GetObject` only on the object resource.

### 3.3 Lifecycle backstop

Applied by the operator after approval and read back. It collects only objects the sweeper could not learn about, so its delay must exceed the evidence retention the ledger keeps (seven days) plus the interval at which an operator reconciles ambiguous uploads:

```json
{
  "Rules": [
    {
      "ID": "invoice-pdf-backstop",
      "Status": "Enabled",
      "Filter": { "Tag": { "Key": "eyadex-kind", "Value": "invoice-pdf" } },
      "Expiration": { "Days": 14 }
    }
  ]
}
```

Fourteen days is a proposal for the owner, not a measured number. The normal path is the worker's own sweep: a ready artifact expires after 24 hours and its object is deleted by the sweeper.

### 3.4 Proofs, with opaque synthetic keys only

A test double does not satisfy any of them. Record each answer in the receipt (section 7).

1. **Private:** an anonymous GET of a synthetic object is refused; the bucket has no public policy.
2. **Never versioned:** the versioning read-back is empty. `Enabled` and `Suspended` both fail this gate.
3. **Least privilege:** the worker writes, reads and deletes under `clinic/<synthetic>/invoice-pdfs/…`; a write or delete under any other prefix and in the medical bucket is refused; every principal's listing is refused; the API reader's write is refused; the logo reader's write and its read of `clinic/<synthetic>/attachments/…` are refused.
4. **Tag:** the written object carries `eyadex-kind=invoice-pdf`; read it back.
5. **Conditional write:** a second PUT of the same key with `If-None-Match: *` fails with 412 and the first object is unchanged. A PUT of a missing key succeeds.
6. **Definitive absence:** HEAD of a deleted key answers 404, and a wrong identity answers 403. Only the 404 may be read as absent, as `S3PdfBlobs.exists` does.
7. **Logo immutability:** a second upload of an existing logo key is refused. Achieve it by one of the two ways the P4b-3 plan names: the API uploads logos with `If-None-Match: *` (a code change, proposed as a small slice), or a bucket policy that denies overwriting an existing `clinic/*/logo/*` object. Whichever is chosen, prove it with a refused second upload.
8. **Lifecycle:** the rule read-back equals section 3.3. Do not wait for an object to expire to prove it; an observed read-back is not proof of collection, and the staging exercise (section 5) covers a real deletion by the sweeper.
9. **Boot check:** with the switch on and a wrong bucket name, the worker refuses to start with a sanitized configuration error that names `INVOICE_PDF_BLOB_S3_BUCKET` and no value.

## 4. Stop grace (gate 7)

With the pipeline on, the worker drains for up to 75 s and a watchdog fires at 90 s (ADR-0043). A supervisor that kills the container earlier turns a clean stop into a retirement exit and can leave a renderer child behind. The setting is per deployment: the orchestrator's stop grace period of `eyadex-worker-<env>`, 60 s today (`docs/specs/staging-runbook.md` §6).

1. Raise it to **120 s** (`120000000000` ns) on the staging worker and redeploy. The disabled worker keeps working with it: 60 s was a floor for the 45 s watchdog, not a tuned value.
2. Read it back from the running container: `docker inspect --format '{{.Config.StopTimeout}}' <worker container>` prints the configured seconds. A value at or below 90 fails the gate.
3. Exercise it on staging with the pipeline on: stop the worker while a synthetic job is running. The worker log must end with its drain line, the container's exit code must be 0, and `docker ps` must list no renderer process left behind.
4. Record the read-back and the exit code for staging, then repeat steps 1 to 3 for production before gate 10.

The image proves its own behaviour in CI (`docker/tests/pdf-worker-runtime.mjs`): `retire()` alone and a `SIGTERM` racing `retire()` both exit 1 after a drained stop. The external grace is the part CI cannot see.

## 5. Staging exercise (gate 8)

Synthetic data only, in the owner's signed-in staging session. The agent never types a password.

Preconditions, each one checked and written down before anything is switched on:

- Staging runs a `main` SHA that contains the P5 code; its database has `0077` and `0078` applied (`sh db/migrate.sh --status` shows none pending) and `db/tests/rls-isolation.sql` printed "PDF ledger probes included".
- Section 3 passes for the staging bucket; section 4 passes for the staging worker.
- The owner pasted the staging PDF secrets in Dokploy (names only, `docs/specs/staging-runbook.md` §10). `INVOICE_PDF_RENDERER_REVISION` is the same value in the API and the worker.
- Two synthetic clinics, each with a branch, a logo, two invoices (one issued, one voided) and an Arabic and an English patient name; members with `view:invoices:own` at clinic scope, at branch scope and at own scope; one member of the second clinic; one member whose permission will be revoked during the test.

Steps and what must be observed:

| #   | Action                                                                                        | Expected                                                                                          |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Switch the worker on, then the API. Read the worker's ready endpoint and log.                 | Ready; the log shows the prerequisite checks passed and names no value.                           |
| 2   | Clinic-scope member requests the PDF of the issued invoice.                                   | `pending`, then `ready`; the open returns a PDF with the right number, totals, logo and language. |
| 3   | Repeat in Arabic and in English, at 390 and 1440, with the web card.                          | Same result; each state shows its own text.                                                       |
| 4   | Open the voided invoice.                                                                      | The PDF carries the void banner; the issued bytes are never served.                               |
| 5   | The second clinic's member requests the first clinic's invoice id.                            | `not_found`; no job exists afterwards.                                                            |
| 6   | A member without the permission, and a branch member outside the branch, request or download. | Refused; no audit row of an open.                                                                 |
| 7   | Revoke a member's permission while the job is pending, then try to download.                  | Refused at the next call; the job itself is not cancelled.                                        |
| 8   | Revoke after `ready`, before the download.                                                    | Refused; no audit row.                                                                            |
| 9   | Edit the invoice's patient name after `ready`, then download.                                 | `request_required`; the old bytes are never served; a new request produces the new name.          |
| 10  | One audit row per successful download, with the actual viewer.                                | Read the count only; no patient names in the evidence.                                            |
| 11  | Disable the worker and restart it with a pending job.                                         | Zero PDF activity in the log; the job is still pending afterwards.                                |
| 12  | The sweeper run for an artifact made expired by the test clock.                               | The object is gone (404) and the row is `deleted`.                                                |
| 13  | `sh docker/smoke-test.sh staging-app.eyadex.com staging-platform.eyadex.com`                  | All checks pass.                                                                                  |

Close: switch both off, confirm the marker `pdf_unavailable` again, keep the synthetic clinics for the next run or remove them through the normal flows, and file the answers in the receipt. Steps 11 and 12 need a way to age a job that the staging deployment does not have today: run them on a disposable environment with a test clock, and say so in the receipt.

## 6. Production activation (gate 10) and rollback

A separate decision, taken only when gates 1 to 9 hold with receipts.

Order:

1. Gates 3 to 7 done and recorded for production.
2. Deploy the release with both switches off. Confirm the anonymous smoke test passes.
3. Stop merges for the window. Enable the **worker** first: ready endpoint, log with the prerequisite checks and no PDF activity.
4. Enable the **API**. The marker stops answering for authorized calls.
5. One synthetic request from a clinic the owner controls, through the real screens, to `ready` and a download.
6. Watch the queue, refusals, reader failures and the worker's restart count for the first hour, then resume merges.

Rollback (P4b-3 plan, "Rollout, recovery and rollback"): on an isolation failure, a stale publication, repeated retirement, an unresolved write, a missed cleanup or resource exhaustion, stop API admission and delivery first, drain or contain the worker, restore both switches off, restart under the approved procedure, and confirm the marker answers again and unrelated work is healthy. Roll code back by a normal revert if needed. Never rewrite history, reset counters, force job states or remove evidence by hand. Keys, ledger rows and objects stay. Disabling also pauses recovery, sweeping and purge: record the backlog age and escalate the retention risk while disabled.

The migrations are not rolled back with the feature: the ledger stays, empty and unused.

## 7. Receipts

```
Storage receipt — <environment>
Bucket: …  created (UTC): …  versioning read-back: …  public access blocked: yes
Principals: worker …  logo reader …  API reader …  (names only)
Lifecycle read-back: …
Proofs 1–9: … … … … … … … … …  Operator: …  Owner approval: …

Stop grace receipt — <environment>
Configured: … s   docker inspect read-back: … s   drain test exit code: …   child processes left: 0

Staging exercise receipt
Release SHA: …  staging SHA: …  migrations status: none pending
Steps 1–13: …  not run and why: …  switches off again at (UTC): …

Activation receipt
Owner decision (text and time): …  worker enabled (UTC): …  API enabled (UTC): …
First request: …  smoke test: …  rollbacks: none / at … (reason)
```
