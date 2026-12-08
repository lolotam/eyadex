import { randomUUID } from "node:crypto";
import { sql, type Database } from "@eyadex/db";

import { owner, ownerJson, q } from "./pdf-job-fixtures.ts";

export interface ArtifactRow {
  readonly id: string;
  readonly job_id: string;
  readonly upload_id: string;
  readonly state: string;
  readonly cipher_key_version: number;
  readonly byte_length: string;
  readonly published_at: string;
  readonly expires_at: string;
  readonly deleted_at: string | null;
}

const ARTIFACT_COLUMNS = `id::text,job_id::text,upload_id::text,state,cipher_key_version,
  byte_length::text,published_at::text,expires_at::text,deleted_at::text`;

/**
 * يزرع صف أثر `ready` كـ `eyadex_owner` عشان عيادة تانية يكون عندها أثر خاص بيها في اختبار العزل.
 *
 * الحارس `invoice_pdf_artifact_upload_guard` شغّال: هو اللي بيكتب `published_at` و`expires_at` من
 * ساعة القاعدة، وبيشترط إن صف المحاولة موجود ومش في حالة تنظيف.
 */
export function seedArtifactRow(clinicId: string, jobId: string, uploadId: string): string {
  const artifactId = randomUUID();
  owner(`INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,
      byte_length,published_at,expires_at)
    VALUES (${q(clinicId)},${q(artifactId)},${q(jobId)},${q(uploadId)},'ready',1,2048,
      clock_timestamp(),clock_timestamp()+interval '24 hours')`);
  return artifactId;
}

export function readArtifactRows(clinicId: string, jobId: string): ArtifactRow[] {
  return ownerJson<ArtifactRow[]>(`SELECT ${ARTIFACT_COLUMNS} FROM invoice_pdf_artifacts
    WHERE clinic_id=${q(clinicId)} AND job_id=${q(jobId)} ORDER BY id`);
}

/** كل صفوف الأثر اللي العيادة دي تشوفها كـ `eyadex_app`، من غير أي فلتر على المهمة. */
export function readVisibleArtifacts(db: Database, clinicId: string): Promise<ArtifactRow[]> {
  return db.withTenant(clinicId, (tx) =>
    tx.execute<ArtifactRow>(sql`SELECT id::text,job_id::text,upload_id::text,state,
      cipher_key_version,byte_length::text,published_at::text,expires_at::text,deleted_at::text
      FROM invoice_pdf_artifacts ORDER BY id`),
  );
}

/** إثبات من القاعدة نفسها إن `ready_until` هي `expires_at` بتاع الأثر بالظبط، مش بالتقريب. */
export function readyUntilMirrorsExpiry(clinicId: string, jobId: string): boolean {
  return (
    owner(`SELECT j.ready_until = a.expires_at FROM invoice_pdf_jobs j
      JOIN invoice_pdf_artifacts a ON a.clinic_id=j.clinic_id AND a.job_id=j.id
      WHERE j.clinic_id=${q(clinicId)} AND j.id=${q(jobId)}`) === "t"
  );
}
