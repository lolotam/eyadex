# ADR-0040: Sealing contract for stored invoice PDF artifacts

Status: accepted for local implementation and review only. No storage is provisioned and the feature
stays disabled.
Date: 2026-12-23
Related: ADR-0028 (field encryption and the civil ID blind index), ADR-0036 (private storage and
bounded finance exports), ADR-0038 (job ledger), migration 0077 (upload attempts and artifacts).

## Context

A published invoice PDF is a tenant document that names a patient and a clinic. The object store must
never hold it as plaintext, and the platform must not be able to read it. The finance exports already
solve the same problem with `SealedFile` from `@eyadex/secrets`: only ciphertext reaches a disk or the
store, and every record is bound to one clinic, one place and one chunk index.

P4b-3b makes the worker the first writer of a PDF artifact. P5 will make the API the reader, in another
process and another pull request. Two sides that must agree byte for byte cannot be left to a convention
remembered across two reviews, so the contract is frozen here and by an interoperability fixture before
either side is written.

The owner decided on 2026-12-23 to reuse the medical key ring instead of adding a secret.

## Decision

### The place of an artifact

A PDF artifact is sealed for exactly one `FieldRef`:

- `table` is `invoice_pdf_upload_attempts`;
- `column` is `content`;
- `rowId` is the job id and the upload id, joined with one `/`.

Both identifiers exist before the first PUT, so the writer knows the place before any byte is sealed.
The artifact id is generated later, at publication, and is deliberately not part of the place. The
reference names a logical object; it adds no column and no migration.

### The key ring

Sealing uses the existing `FieldCipher` built from `MEDICAL_MASTER_KEY_V<n>` and `MEDICAL_KEY_VERSION`,
exactly as the finance exports build it. There is no new secret and no change to `@eyadex/secrets`. The
key is derived per clinic and the authenticated data is `table:column:clinicId:rowId`, so:

- an artifact of one clinic cannot be opened as another clinic's;
- an artifact cannot be opened as a medical field or as a finance export, because the table and the
  column differ;
- one artifact cannot be substituted for another of the same clinic, because the job and upload ids
  differ;
- a chunk cannot be moved, dropped or replayed at another index, because the index is part of each
  record's place.

Every prior key version stays in the environment for as long as artifacts sealed with it can exist: the
24-hour artifact life plus the seven-day evidence retention.

### The stored format

The stored object is the `SealedFile` stream, unchanged: the magic `EYADEXE1`, then records of a four-byte
big-endian length and one field envelope, and a final record that commits the plaintext length and its
SHA-256 digest. The ledger stores the plaintext length (`byte_length`) and the sealing version
(`cipher_key_version`). It does not store the stored length, so a reader never depends on one.

Note added on 2026-12-25 (ADR-0044, P5): the sentence above is about the ledger. The reader does use a
stored length, taken from the object store's own metadata and required before anything is spooled. It
bounds the ciphertext spool, and `SealedFile.receive` refuses an object longer or shorter than that
count. Nothing reads a stored length from the ledger, and the ledger's plaintext length is never used
as a stored length.

### Who may write and read

Only the worker seals and uploads, and only through one conditional PUT per allocation (ADR-0038). Only
the API, inside the tenant boundary and after its own authorization, may receive and open an artifact.
The plaintext exists in process memory only: never in a log, an event, a temporary file, or a response
other than the download itself.

## Consequences

An interoperability fixture pins the contract from the writer side: a sealed artifact round-trips through
`SealedFile.receive`, `verify` and `plaintext`, and a wrong clinic, job or upload, or one corrupted byte,
fails. A change to the reference, to the sealing call or to the file format of `@eyadex/secrets` fails that
fixture instead of silently orphaning every stored artifact.

The P5 reader must build the same reference from the same two identifiers. The fixture gains the reader
side when that code is written. Until then the writer has no consumer, which is intended: the feature is
disabled.

Reusing the medical key ring means that rotating that ring also rotates the artifact ring. That is
accepted: a rotation is already one operation for every sealed value, and it never requires
re-encryption of stored data.
