import { getViewConfig, type PgColumn } from "drizzle-orm/pg-core";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  databaseShapes,
  mirrorShape,
  type Shape,
  sqlTypeOf,
  tables,
  views,
} from "../schema-drift-shapes.ts";
import { createOwner } from "./test-database.ts";

// db/sql is the source of truth; this test fails when the Drizzle mirror stops describing it.
describe("Drizzle schema mirror vs db/sql", () => {
  let owner: Sql;
  let actual: Map<string, Shape>;
  const mirror = new Map(tables.map(mirrorShape));

  beforeAll(async () => {
    owner = createOwner();
    actual = await databaseShapes(owner);
  });
  afterAll(async () => {
    await owner.end({ timeout: 5 });
  });

  it("mirrors exactly the tables the baseline creates", () => {
    expect([...mirror.keys()].sort()).toEqual([...actual.keys()].sort());
  });

  it.each([...mirror.keys()])("%s matches columns, keys, indexes and checks", (name) => {
    expect(mirror.get(name)).toEqual(actual.get(name));
  });

  // Views carry no NOT NULL in the catalog, so a view is compared by column name, type and order.
  it("mirrors exactly the views the baseline creates, column by column", async () => {
    const rows = await owner<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT c.table_name, c.column_name, c.data_type
      FROM information_schema.columns c
      JOIN information_schema.views v ON v.table_schema = c.table_schema AND v.table_name = c.table_name
      WHERE c.table_schema = 'public'
      ORDER BY c.table_name, c.ordinal_position`;
    const inDatabase = new Map<string, string[]>();
    for (const r of rows) {
      inDatabase.set(r.table_name, [
        ...(inDatabase.get(r.table_name) ?? []),
        `${r.column_name}:${r.data_type}`,
      ]);
    }
    const inMirror = new Map(
      views.map((view) => {
        const config = getViewConfig(view);
        const fields = Object.values(config.selectedFields as Record<string, PgColumn>);
        return [config.name, fields.map((c) => `${c.name}:${sqlTypeOf(c.getSQLType())}`)] as const;
      }),
    );
    expect(inMirror).toEqual(inDatabase);
  });
});
