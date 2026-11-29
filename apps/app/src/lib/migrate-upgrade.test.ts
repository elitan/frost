import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runMigrations } from "./migrate";

const TEST_DIR = join(process.cwd(), "test-migrate-integration-tmp");
const TEST_DB = join(TEST_DIR, "test.db");
const PROD_SCHEMA_DIR = join(process.cwd(), "schema");
const MIGRATION_COUNT = readdirSync(PROD_SCHEMA_DIR).filter((f) =>
  f.endsWith(".sql"),
).length;

describe("migrate integration", () => {
  beforeEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
  });

  test("all production migrations apply cleanly to fresh database", () => {
    const result = runMigrations({
      dbPath: TEST_DB,
      schemaDir: PROD_SCHEMA_DIR,
    });

    expect(result.applied).toBe(MIGRATION_COUNT);
    expect(result.bootstrapped).toBe(false);
  });

  test("upgrades preserve legacy database services and their volume IDs", () => {
    const firstTenMigrations = readdirSync(PROD_SCHEMA_DIR)
      .filter(function isLegacyMigration(file) {
        return Number.parseInt(file.slice(0, 3), 10) <= 10;
      })
      .sort();

    const legacyDb = new Database(TEST_DB);
    legacyDb.exec("PRAGMA journal_mode = WAL");
    legacyDb.exec("PRAGMA foreign_keys = ON");
    legacyDb.exec(`
      CREATE TABLE _migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        applied_at INTEGER NOT NULL
      )
    `);
    for (const file of firstTenMigrations) {
      legacyDb.exec(readFileSync(join(PROD_SCHEMA_DIR, file), "utf-8"));
      legacyDb
        .prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)")
        .run(file, Date.now());
    }
    legacyDb
      .prepare(
        "INSERT INTO projects (id, name, env_vars, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("legacy-project", "Legacy", "[]", Date.now());
    legacyDb
      .prepare(
        "INSERT INTO environments (id, project_id, name, type, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-environment",
        "legacy-project",
        "production",
        "production",
        Date.now(),
      );
    legacyDb
      .prepare(
        "INSERT INTO services (id, environment_id, name, deploy_type, service_type, image_url, env_vars, volumes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-postgres",
        "legacy-environment",
        "postgres",
        "image",
        "database",
        "postgres:16-alpine",
        "[]",
        '[{"name":"data","path":"/var/lib/postgresql/data"}]',
        Date.now(),
      );
    legacyDb
      .prepare(
        "INSERT INTO deployments (id, service_id, environment_id, commit_sha, status, volumes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-deployment",
        "legacy-postgres",
        "legacy-environment",
        "postgres-16",
        "running",
        '[{"name":"data","path":"/var/lib/postgresql/data"}]',
        Date.now(),
      );
    legacyDb.close();

    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const migratedDb = new Database(TEST_DB, { readonly: true });
    const service = migratedDb
      .prepare(
        "SELECT id, service_type, volumes FROM services WHERE name = 'postgres'",
      )
      .get() as {
      id: string;
      service_type: string;
      volumes: string;
    };
    const deployment = migratedDb
      .prepare(
        "SELECT service_id FROM deployments WHERE commit_sha = 'postgres-16'",
      )
      .get() as { service_id: string };
    migratedDb.close();

    expect(service.id).toBe("legacy-postgres");
    expect(service.service_type).toBe("database");
    expect(service.volumes).toContain("/var/lib/postgresql/data");
    expect(deployment.service_id).toBe("legacy-postgres");
  });

  test("scale-to-zero migration enables existing apps but not databases", () => {
    const partialSchemaDir = join(TEST_DIR, "schema-before-027");
    mkdirSync(partialSchemaDir, { recursive: true });
    for (const file of readdirSync(PROD_SCHEMA_DIR)) {
      if (file.endsWith(".sql") && file < "027") {
        writeFileSync(
          join(partialSchemaDir, file),
          readFileSync(join(PROD_SCHEMA_DIR, file)),
        );
      }
    }
    runMigrations({ dbPath: TEST_DB, schemaDir: partialSchemaDir });

    const before = new Database(TEST_DB);
    before.exec(`
      INSERT INTO projects (id, name, env_vars, created_at) VALUES ('p1', 'p1', '[]', 1);
      INSERT INTO environments (id, project_id, name, type, is_ephemeral, created_at)
        VALUES ('e1', 'p1', 'production', 'production', 0, 1);
      INSERT INTO services (id, environment_id, name, deploy_type, service_type, env_vars, created_at)
        VALUES ('s-app', 'e1', 'app', 'image', 'app', '[]', 1),
               ('s-db', 'e1', 'db', 'image', 'database', '[]', 1);
    `);
    before.close();

    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const after = new Database(TEST_DB);
    const rows = after
      .prepare(
        "SELECT id, scale_to_zero_minutes AS minutes FROM services ORDER BY id",
      )
      .all() as Array<{ id: string; minutes: number | null }>;
    after.close();
    expect(rows).toEqual([
      { id: "s-app", minutes: 15 },
      { id: "s-db", minutes: null },
    ]);
  });

  test("all expected tables exist after migrations", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    db.close();

    const tableNames = tables.map((t) => t.name);

    expect(tableNames).toContain("_migrations");
    expect(tableNames).toContain("projects");
    expect(tableNames).toContain("services");
    expect(tableNames).toContain("deployments");
    expect(tableNames).toContain("domains");
    expect(tableNames).toContain("settings");
    expect(tableNames).toContain("github_installations");
    expect(tableNames).toContain("metrics");
    expect(tableNames).toContain("api_keys");
    expect(tableNames).toContain("registries");
  });

  test("services table has expected columns", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const columns = db.prepare("PRAGMA table_info(services)").all() as Array<{
      name: string;
      type: string;
    }>;
    db.close();

    const columnNames = columns.map((c) => c.name);

    expect(columnNames).toContain("id");
    expect(columnNames).toContain("environment_id");
    expect(columnNames).toContain("name");
    expect(columnNames).toContain("deploy_type");
    expect(columnNames).toContain("repo_url");
    expect(columnNames).toContain("branch");
    expect(columnNames).toContain("dockerfile_path");
    expect(columnNames).toContain("build_context");
    expect(columnNames).toContain("image_url");
    expect(columnNames).toContain("env_vars");
    expect(columnNames).toContain("container_port");
    expect(columnNames).toContain("health_check_path");
    expect(columnNames).toContain("health_check_timeout");
    expect(columnNames).toContain("auto_deploy");
    expect(columnNames).toContain("service_type");
    expect(columnNames).toContain("volumes");
    expect(columnNames).toContain("tcp_proxy_port");
    expect(columnNames).toContain("current_deployment_id");
    expect(columnNames).toContain("memory_limit");
    expect(columnNames).toContain("cpu_limit");
    expect(columnNames).toContain("shutdown_timeout");
    expect(columnNames).toContain("request_timeout");
    expect(columnNames).toContain("registry_id");
  });

  test("deployments table has expected columns", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const columns = db
      .prepare("PRAGMA table_info(deployments)")
      .all() as Array<{
      name: string;
    }>;
    db.close();

    const columnNames = columns.map((c) => c.name);

    expect(columnNames).toContain("id");
    expect(columnNames).toContain("environment_id");
    expect(columnNames).toContain("service_id");
    expect(columnNames).toContain("commit_sha");
    expect(columnNames).toContain("status");
    expect(columnNames).toContain("container_id");
    expect(columnNames).toContain("host_port");
    expect(columnNames).toContain("build_log");
    expect(columnNames).toContain("image_name");
    expect(columnNames).toContain("env_vars_snapshot");
    expect(columnNames).toContain("rollback_eligible");
    expect(columnNames).toContain("git_commit_sha");
    expect(columnNames).toContain("git_branch");
  });

  test("domains table has expected columns", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const columns = db.prepare("PRAGMA table_info(domains)").all() as Array<{
      name: string;
    }>;
    db.close();

    const columnNames = columns.map((c) => c.name);

    expect(columnNames).toContain("id");
    expect(columnNames).toContain("service_id");
    expect(columnNames).toContain("domain");
    expect(columnNames).toContain("type");
    expect(columnNames).toContain("redirect_target");
    expect(columnNames).toContain("redirect_code");
    expect(columnNames).toContain("dns_verified");
    expect(columnNames).toContain("ssl_status");
    expect(columnNames).toContain("is_system");
  });

  test("replicas created_at column uses integer type", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const column = db.prepare("PRAGMA table_info(replicas)").all() as Array<{
      name: string;
      type: string;
    }>;
    db.close();

    const createdAt = column.find((c) => c.name === "created_at");
    expect(createdAt).toBeDefined();
    expect(createdAt?.type.toUpperCase()).toBe("INTEGER");
  });

  test("replica status check keeps known values and fails unknown ones", () => {
    const preCheckSchemaDir = join(TEST_DIR, "schema-pre-028");
    mkdirSync(preCheckSchemaDir, { recursive: true });
    for (const file of readdirSync(PROD_SCHEMA_DIR)) {
      if (file.endsWith(".sql") && Number.parseInt(file.slice(0, 3), 10) < 28) {
        writeFileSync(
          join(preCheckSchemaDir, file),
          readFileSync(join(PROD_SCHEMA_DIR, file), "utf-8"),
        );
      }
    }
    runMigrations({ dbPath: TEST_DB, schemaDir: preCheckSchemaDir });

    const now = Date.now();
    const seed = new Database(TEST_DB);
    seed.exec("PRAGMA foreign_keys = ON");
    seed
      .prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)")
      .run("proj_r", "r", now);
    seed
      .prepare(
        "INSERT INTO environments (id, project_id, name, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("env_r", "proj_r", "production", now);
    seed
      .prepare(
        "INSERT INTO services (id, environment_id, name, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("svc_r", "env_r", "web", now);
    seed
      .prepare(
        "INSERT INTO deployments (id, service_id, environment_id, commit_sha, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("dep_r", "svc_r", "env_r", "abc1234", now);
    const insertReplica = seed.prepare(
      "INSERT INTO replicas (id, deployment_id, replica_index, status) VALUES (?, ?, ?, ?)",
    );
    insertReplica.run("rep_ok", "dep_r", 0, "running");
    insertReplica.run("rep_bad", "dep_r", 1, "bogus");
    seed.close();

    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const rows = db
      .prepare("SELECT id, status FROM replicas ORDER BY replica_index")
      .all();
    expect(rows).toEqual([
      { id: "rep_ok", status: "running" },
      { id: "rep_bad", status: "failed" },
    ]);
    expect(() =>
      db
        .prepare(
          "INSERT INTO replicas (id, deployment_id, replica_index, status) VALUES (?, ?, ?, ?)",
        )
        .run("rep_new", "dep_r", 2, "bogus"),
    ).toThrow();
    db.close();
  });

  test("foreign key constraints are enabled and work", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    db.exec("PRAGMA foreign_keys = ON");

    const projectId = "test-project-123";
    db.prepare(
      "INSERT INTO projects (id, name, env_vars, created_at) VALUES (?, ?, ?, ?)",
    ).run(projectId, "Test Project", "{}", Date.now());

    const envId = "test-env-123";
    db.prepare(
      "INSERT INTO environments (id, project_id, name, created_at) VALUES (?, ?, ?, ?)",
    ).run(envId, projectId, "production", Date.now());

    const serviceId = "test-service-456";
    db.prepare(
      "INSERT INTO services (id, environment_id, name, deploy_type, env_vars, created_at, service_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(serviceId, envId, "test-svc", "repo", "{}", Date.now(), "app");

    expect(() => {
      db.prepare(
        "INSERT INTO services (id, environment_id, name, deploy_type, env_vars, created_at, service_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "orphan-service",
        "non-existent-env",
        "orphan",
        "repo",
        "{}",
        Date.now(),
        "app",
      );
    }).toThrow();

    db.close();
  });

  test("cascade delete works for services when environment is deleted", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    db.exec("PRAGMA foreign_keys = ON");

    const projectId = "cascade-test-project";
    db.prepare(
      "INSERT INTO projects (id, name, env_vars, created_at) VALUES (?, ?, ?, ?)",
    ).run(projectId, "Cascade Test", "{}", Date.now());

    const envId = "cascade-test-env";
    db.prepare(
      "INSERT INTO environments (id, project_id, name, created_at) VALUES (?, ?, ?, ?)",
    ).run(envId, projectId, "production", Date.now());

    db.prepare(
      "INSERT INTO services (id, environment_id, name, deploy_type, env_vars, created_at, service_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("svc-1", envId, "svc1", "repo", "{}", Date.now(), "app");

    db.prepare(
      "INSERT INTO services (id, environment_id, name, deploy_type, env_vars, created_at, service_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("svc-2", envId, "svc2", "image", "{}", Date.now(), "app");

    let services = db
      .prepare("SELECT id FROM services WHERE environment_id = ?")
      .all(envId) as Array<{ id: string }>;
    expect(services).toHaveLength(2);

    db.prepare("DELETE FROM environments WHERE id = ?").run(envId);

    services = db
      .prepare("SELECT id FROM services WHERE environment_id = ?")
      .all(envId) as Array<{ id: string }>;
    expect(services).toHaveLength(0);

    db.close();
  });

  test("running migrations twice is safe (idempotent)", () => {
    const first = runMigrations({
      dbPath: TEST_DB,
      schemaDir: PROD_SCHEMA_DIR,
    });
    expect(first.applied).toBe(MIGRATION_COUNT);

    const second = runMigrations({
      dbPath: TEST_DB,
      schemaDir: PROD_SCHEMA_DIR,
    });
    expect(second.applied).toBe(0);
    expect(second.bootstrapped).toBe(false);

    const db = new Database(TEST_DB);
    const migrations = db
      .prepare("SELECT name FROM _migrations ORDER BY name")
      .all() as Array<{ name: string }>;
    db.close();

    expect(migrations).toHaveLength(MIGRATION_COUNT);
  });

  test("WAL mode is enabled after migrations", () => {
    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db = new Database(TEST_DB);
    const result = db.prepare("PRAGMA journal_mode").get() as {
      journal_mode: string;
    };
    db.close();

    expect(result.journal_mode).toBe("wal");
  });
});

describe("migrate bootstrap scenarios", () => {
  beforeEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
  });

  test("bootstraps database with existing projects table", () => {
    const db = new Database(TEST_DB);
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        env_vars TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )
    `);
    db.exec(
      "INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Test', 123)",
    );
    db.close();

    const result = runMigrations({
      dbPath: TEST_DB,
      schemaDir: PROD_SCHEMA_DIR,
    });

    expect(result.bootstrapped).toBe(true);
    expect(result.applied).toBe(0);

    const db2 = new Database(TEST_DB);
    const migrations = db2
      .prepare("SELECT name FROM _migrations")
      .all() as Array<{ name: string }>;
    db2.close();

    expect(migrations).toHaveLength(MIGRATION_COUNT);
  });

  test("bootstrap preserves existing data", () => {
    const db = new Database(TEST_DB);
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        env_vars TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      )
    `);
    db.exec(
      "INSERT INTO projects (id, name, created_at) VALUES ('existing-project', 'Preserved', 999)",
    );
    db.close();

    runMigrations({ dbPath: TEST_DB, schemaDir: PROD_SCHEMA_DIR });

    const db2 = new Database(TEST_DB);
    const project = db2
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get("existing-project") as { id: string; name: string };
    db2.close();

    expect(project).toBeDefined();
    expect(project.name).toBe("Preserved");
  });

  test("new migrations apply after bootstrap on next run", () => {
    const testSchemaDir = join(TEST_DIR, "schema");
    mkdirSync(testSchemaDir);

    writeFileSync(
      join(testSchemaDir, "001-init.sql"),
      "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);",
    );

    const db = new Database(TEST_DB);
    db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT)");
    db.close();

    const bootstrap = runMigrations({
      dbPath: TEST_DB,
      schemaDir: testSchemaDir,
    });
    expect(bootstrap.bootstrapped).toBe(true);

    writeFileSync(
      join(testSchemaDir, "002-new.sql"),
      "CREATE TABLE new_table (id TEXT PRIMARY KEY);",
    );

    const second = runMigrations({ dbPath: TEST_DB, schemaDir: testSchemaDir });
    expect(second.applied).toBe(1);
    expect(second.bootstrapped).toBe(false);

    const db2 = new Database(TEST_DB);
    const tables = db2
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='new_table'",
      )
      .get();
    db2.close();

    expect(tables).toBeDefined();
  });
});

describe("migrate edge cases", () => {
  beforeEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
  });

  test("handles empty schema directory", () => {
    const emptySchemaDir = join(TEST_DIR, "empty-schema");
    mkdirSync(emptySchemaDir);

    const result = runMigrations({
      dbPath: TEST_DB,
      schemaDir: emptySchemaDir,
    });

    expect(result.applied).toBe(0);
    expect(result.bootstrapped).toBe(false);
  });

  test("ignores non-sql files in schema directory", () => {
    const schemaDir = join(TEST_DIR, "schema");
    mkdirSync(schemaDir);

    writeFileSync(
      join(schemaDir, "001-init.sql"),
      "CREATE TABLE test (id INTEGER);",
    );
    writeFileSync(join(schemaDir, "README.md"), "# Migrations");
    writeFileSync(join(schemaDir, ".gitkeep"), "");
    writeFileSync(
      join(schemaDir, "002-test.sql.bak"),
      "CREATE TABLE backup (id INTEGER);",
    );

    const result = runMigrations({ dbPath: TEST_DB, schemaDir });

    expect(result.applied).toBe(1);

    const db = new Database(TEST_DB);
    const migrations = db
      .prepare("SELECT name FROM _migrations")
      .all() as Array<{ name: string }>;
    db.close();

    expect(migrations).toHaveLength(1);
    expect(migrations[0].name).toBe("001-init.sql");
  });

  test("handles migration with multiple statements", () => {
    const schemaDir = join(TEST_DIR, "schema");
    mkdirSync(schemaDir);

    writeFileSync(
      join(schemaDir, "001-multi.sql"),
      `
      CREATE TABLE a (id INTEGER PRIMARY KEY);
      CREATE TABLE b (id INTEGER PRIMARY KEY);
      CREATE TABLE c (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id));
      CREATE INDEX idx_c_a ON c(a_id);
      `,
    );

    const result = runMigrations({ dbPath: TEST_DB, schemaDir });
    expect(result.applied).toBe(1);

    const db = new Database(TEST_DB);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    db.close();

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toContain("a");
    expect(tableNames).toContain("b");
    expect(tableNames).toContain("c");
  });

  test("partial failure does not corrupt migration state", () => {
    const schemaDir = join(TEST_DIR, "schema");
    mkdirSync(schemaDir);

    writeFileSync(
      join(schemaDir, "001-good.sql"),
      "CREATE TABLE good (id INTEGER);",
    );
    writeFileSync(
      join(schemaDir, "002-bad.sql"),
      "CREATE TABLE bad (id INTEGER); INVALID SQL HERE;",
    );
    writeFileSync(
      join(schemaDir, "003-never.sql"),
      "CREATE TABLE never (id INTEGER);",
    );

    expect(() => runMigrations({ dbPath: TEST_DB, schemaDir })).toThrow();

    const db = new Database(TEST_DB);
    const migrations = db
      .prepare("SELECT name FROM _migrations")
      .all() as Array<{ name: string }>;
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name != '_migrations'",
      )
      .all() as Array<{ name: string }>;
    db.close();

    expect(migrations).toHaveLength(1);
    expect(migrations[0].name).toBe("001-good.sql");

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toContain("good");
    expect(tableNames).not.toContain("bad");
    expect(tableNames).not.toContain("never");
  });

  test("can resume after fixing failed migration", () => {
    const schemaDir = join(TEST_DIR, "schema");
    mkdirSync(schemaDir);

    writeFileSync(
      join(schemaDir, "001-good.sql"),
      "CREATE TABLE good (id INTEGER);",
    );
    writeFileSync(join(schemaDir, "002-bad.sql"), "INVALID SQL;");

    expect(() => runMigrations({ dbPath: TEST_DB, schemaDir })).toThrow();

    writeFileSync(
      join(schemaDir, "002-bad.sql"),
      "CREATE TABLE fixed (id INTEGER);",
    );

    const result = runMigrations({ dbPath: TEST_DB, schemaDir });
    expect(result.applied).toBe(1);

    const db = new Database(TEST_DB);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    db.close();

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toContain("good");
    expect(tableNames).toContain("fixed");
  });
});
