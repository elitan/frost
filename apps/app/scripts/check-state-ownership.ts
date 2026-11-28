/**
 * Architecture ratchet for state columns and the deployment status vocabulary.
 *
 *   state-writes   `updateTable(t).set({ col })` on an owned column from a file
 *                  that is not that column's owner.
 *   status-copies  A hand-written list, union type or switch over the
 *                  in-progress deployment statuses outside deployment-statuses.ts.
 *
 * Counts per file are pinned in state-ownership-baseline.json and may only go
 * down. Run with --write after removing violations to lower the baseline.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const APP_DIR = join(import.meta.dir, "..");
const SRC_DIR = join(APP_DIR, "src");
const BASELINE_PATH = join(import.meta.dir, "state-ownership-baseline.json");

/** table.column (camelCase, as written in Kysely) → files allowed to write it. */
const OWNED_COLUMNS: Record<string, readonly string[]> = {
  "deployments.status": ["src/lib/deployment-status.ts"],
  // No owner module yet: every write is baseline debt.
  "replicas.status": [],
  "services.sleepingSince": ["src/lib/service-scale-to-zero.ts"],
  "services.currentDeploymentId": ["src/lib/deployer.ts"],
  "databaseTargets.lifecycleStatus": ["src/lib/database-runtime.ts"],
  "databaseImportJobs.status": ["src/lib/postgres-import.ts"],
};

const STATUS_VOCABULARY_OWNER = "src/lib/deployment-statuses.ts";
/** Statuses only the deployment pipeline uses; two of them mark a copy. */
const PIPELINE_STATUSES = new Set([
  "cloning",
  "pulling",
  "building",
  "deploying",
]);
const IGNORED_FILES = new Set(["src/lib/db-types.ts"]);

interface Violation {
  key: string;
  location: string;
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push(path);
    }
  }
  return files;
}

function findUpdatedTable(node: ts.Expression): string | null {
  let current: ts.Expression = node;
  while (true) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "updateTable"
      ) {
        const arg = current.arguments[0];
        return arg && ts.isStringLiteral(arg) ? arg.text : null;
      }
      current = callee;
    } else if (ts.isPropertyAccessExpression(current)) {
      current = current.expression;
    } else if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
    } else {
      return null;
    }
  }
}

function setKeys(literal: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const property of literal.properties) {
    if (
      (ts.isPropertyAssignment(property) ||
        ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ) {
      keys.push(property.name.text);
    }
  }
  return keys;
}

function pipelineStatusCount(values: string[]): number {
  return values.filter((value) => PIPELINE_STATUSES.has(value)).length;
}

function stringLiterals(nodes: readonly ts.Node[]): string[] {
  const values: string[] = [];
  for (const node of nodes) {
    if (ts.isStringLiteral(node)) {
      values.push(node.text);
    } else if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      values.push(node.literal.text);
    } else if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
      values.push(node.expression.text);
    }
  }
  return values;
}

function scanFile(path: string): Violation[] {
  const file = relative(APP_DIR, path);
  if (IGNORED_FILES.has(file)) return [];

  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf-8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: Violation[] = [];

  function at(node: ts.Node): string {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    return `${file}:${line + 1}`;
  }

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "set"
    ) {
      const arg = node.arguments[0];
      const table = findUpdatedTable(node.expression.expression);
      if (table && arg && ts.isObjectLiteralExpression(arg)) {
        for (const key of setKeys(arg)) {
          const column = `${table}.${key}`;
          const owners = OWNED_COLUMNS[column];
          if (owners && !owners.includes(file)) {
            violations.push({
              key: `state-writes|${file}|${column}`,
              location: at(node),
            });
          }
        }
      }
    }

    if (file !== STATUS_VOCABULARY_OWNER) {
      let values: string[] | null = null;
      if (ts.isArrayLiteralExpression(node)) {
        values = stringLiterals(node.elements);
      } else if (ts.isUnionTypeNode(node)) {
        values = stringLiterals(node.types);
      } else if (ts.isCaseBlock(node)) {
        values = stringLiterals(node.clauses);
      }
      if (values && pipelineStatusCount(values) >= 2) {
        violations.push({
          key: `status-copies|${file}`,
          location: at(node),
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(source);
  return violations;
}

function countByKey(violations: Violation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const violation of violations) {
    counts[violation.key] = (counts[violation.key] ?? 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function readBaseline(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf-8"));
  } catch {
    return {};
  }
}

const violations = listSourceFiles(SRC_DIR).flatMap(scanFile);
const counts = countByKey(violations);

if (process.argv.includes("--write")) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(counts, null, 2)}\n`);
  console.log(`Wrote ${Object.keys(counts).length} entries to baseline`);
  process.exit(0);
}

const baseline = readBaseline();
const grown: string[] = [];
const shrunk: string[] = [];
for (const key of new Set([...Object.keys(counts), ...Object.keys(baseline)])) {
  const actual = counts[key] ?? 0;
  const allowed = baseline[key] ?? 0;
  if (actual > allowed) grown.push(`${key}: ${allowed} → ${actual}`);
  if (actual < allowed) shrunk.push(`${key}: ${allowed} → ${actual}`);
}

if (grown.length > 0) {
  console.error("State ownership ratchet grew:");
  for (const line of grown) console.error(`  ${line}`);
  for (const violation of violations) {
    if (grown.some((line) => line.startsWith(`${violation.key}:`))) {
      console.error(`    at ${violation.location} (${violation.key})`);
    }
  }
  console.error(
    "\nRoute state writes through the column's owner module and import status lists from src/lib/deployment-statuses.ts.",
  );
  process.exit(1);
}

if (shrunk.length > 0) {
  console.error("State ownership ratchet shrank; lock it in:");
  for (const line of shrunk) console.error(`  ${line}`);
  console.error("\nRun: bun run check:state --write");
  process.exit(1);
}

console.log(
  `State ownership ratchet OK (${violations.length} baselined violations)`,
);
