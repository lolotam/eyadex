import type { Sql } from "postgres";
import { expect } from "vitest";

/** Updates `memberships.status` (`active` / `deactivated`, 0003/0015 CHECK) and reads it back. */
export async function setMembershipStatus(
  owner: Sql,
  clinicId: string,
  membershipId: string,
  status: "active" | "deactivated",
) {
  await owner`UPDATE memberships SET status = ${status}
    WHERE clinic_id = ${clinicId} AND id = ${membershipId}`;
  const [row] = await owner<{ status: string }[]>`
    SELECT status FROM memberships WHERE clinic_id = ${clinicId} AND id = ${membershipId}`;
  expect(row?.status).toBe(status);
}

/** Reassigns `memberships.role_id` (FK to `roles`) and reads it back. */
export async function setMembershipRole(
  owner: Sql,
  clinicId: string,
  membershipId: string,
  roleId: string,
) {
  await owner`UPDATE memberships SET role_id = ${roleId}
    WHERE clinic_id = ${clinicId} AND id = ${membershipId}`;
  const [row] = await owner<{ role_id: string }[]>`
    SELECT role_id FROM memberships WHERE clinic_id = ${clinicId} AND id = ${membershipId}`;
  expect(row?.role_id).toBe(roleId);
}

/** Toggles `roles.is_active` and reads it back. */
export async function setRoleActive(
  owner: Sql,
  clinicId: string,
  roleId: string,
  isActive: boolean,
) {
  await owner`UPDATE roles SET is_active = ${isActive}
    WHERE clinic_id = ${clinicId} AND id = ${roleId}`;
  const [row] = await owner<{ is_active: boolean }[]>`
    SELECT is_active FROM roles WHERE clinic_id = ${clinicId} AND id = ${roleId}`;
  expect(row?.is_active).toBe(isActive);
}

/** Deletes all permissions of a role (`role_permissions`) and asserts count is 0. */
export async function deleteRolePermissions(owner: Sql, clinicId: string, roleId: string) {
  await owner`DELETE FROM role_permissions WHERE clinic_id = ${clinicId} AND role_id = ${roleId}`;
  const [row] = await owner<{ count: number }[]>`
    SELECT count(*)::int AS count FROM role_permissions
     WHERE clinic_id = ${clinicId} AND role_id = ${roleId}`;
  expect(row?.count).toBe(0);
}

/** Toggles `branches.is_active` and reads it back. */
export async function setBranchActive(
  owner: Sql,
  clinicId: string,
  branchId: string,
  isActive: boolean,
) {
  await owner`UPDATE branches SET is_active = ${isActive}
    WHERE clinic_id = ${clinicId} AND id = ${branchId}`;
  const [row] = await owner<{ is_active: boolean }[]>`
    SELECT is_active FROM branches WHERE clinic_id = ${clinicId} AND id = ${branchId}`;
  expect(row?.is_active).toBe(isActive);
}

/** Removes a member's branch assignment (`membership_branches`) and asserts it is gone. */
export async function deleteMembershipBranch(
  owner: Sql,
  clinicId: string,
  membershipId: string,
  branchId: string,
) {
  await owner`DELETE FROM membership_branches
    WHERE clinic_id = ${clinicId} AND membership_id = ${membershipId} AND branch_id = ${branchId}`;
  const [row] = await owner<{ count: number }[]>`
    SELECT count(*)::int AS count FROM membership_branches
     WHERE clinic_id = ${clinicId} AND membership_id = ${membershipId} AND branch_id = ${branchId}`;
  expect(row?.count).toBe(0);
}

/** Updates `clinics.status` (`active` / `suspended`) and reads it back. */
export async function setClinicStatus(
  owner: Sql,
  clinicId: string,
  status: "active" | "suspended",
) {
  await owner`UPDATE clinics SET status = ${status} WHERE id = ${clinicId}`;
  const [row] = await owner<{ status: string }[]>`
    SELECT status FROM clinics WHERE id = ${clinicId}`;
  expect(row?.status).toBe(status);
}

/** Sets `clinics.expires_at` from a SQL timestamptz expression and asserts future/past direction. */
export async function setClinicExpiresAt(
  owner: Sql,
  clinicId: string,
  expiresAtSql: string,
  expectFuture: boolean,
) {
  await owner.unsafe(`UPDATE clinics SET expires_at = ${expiresAtSql} WHERE id = $1`, [clinicId]);
  const [row] = await owner<{ future: boolean }[]>`
    SELECT (expires_at > clock_timestamp()) AS future FROM clinics WHERE id = ${clinicId}`;
  expect(row?.future).toBe(expectFuture);
}
