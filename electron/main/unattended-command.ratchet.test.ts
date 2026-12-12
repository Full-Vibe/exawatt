/**
 * Nothing in `electron/main` runs a command except through its one owner.
 *
 * BUG-357 was one defect at five-plus sites: `execFile(file, args,
 * { timeout })`, whose timeout signals only the process it spawned and then
 * waits for stdio to close. A grandchild holding the pipes (fish's child, a
 * `git` hook) keeps the callback from ever firing, and whatever awaited it
 * was held for the rest of the run: the Agent Source registry's
 * single-flight, every bus delivery to one Agent, a Session stop.
 * `unattended-command.ts` is the one owner of that now: a detached process
 * group, an answer at the deadline, the group killed.
 *
 * This test is the ratchet. It finds every file under `electron/main` that
 * brings a runnable `child_process` binding into scope, compares the set
 * with KNOWN_SPAWNERS below, and fails on a new one with the fix named, and
 * on a listed one that no longer exists. Inside the files that may spawn, it
 * fails on a spawn or exec call that passes Node's own `timeout`.
 *
 * It finds them by SHAPE:
 *
 *   1. an `import`, `export … from`, `require(…)` or `import(…)` of
 *      `child_process` or `node:child_process` that is not type-only;
 *   2. a call whose callee is named like a spawn or an exec (`spawn`,
 *      `spawnProcess`, `execFile`, `execFileAsync`, `fork`, …) with an
 *      object-literal argument that has a `timeout` property.
 *
 * `node-pty`'s `pty.spawn` (a visible Session) and Electron's
 * `utilityProcess.fork` are not `child_process` and are not counted.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// @scans electron/main/**/*.ts

const MAIN = __dirname;
const OWNER = 'unattended-command.ts';

/**
 * The other files that may start a process, each with why and exactly what
 * it may import. Add one only for a long-lived child the owner cannot hold
 * (never for a command that answers and exits: that is `runCommand`), and
 * say how it is bounded and stopped.
 */
const KNOWN_SPAWNERS: Record<string, { why: string; imports: string[] }> = {
  'ssh-tunnel.ts': {
    imports: ['spawn'],
    why: 'the SSH tunnel lives as long as its connected source; an injectable `spawn` seam, opened under a deadline and stopped through `stopChildProcess`',
  },
  'gateway-bootstrap.ts': {
    imports: ['spawn'],
    why: 'remote `ssh` exec shares the tunnel’s injectable `spawn` seam; answered at its own deadline, then stopped through `stopChildProcess`',
  },
};

const MODULES = new Set(['child_process', 'node:child_process']);
const RUNS_A_PROCESS = /^(?:spawn|exec|fork)/i;

interface Site {
  file: string;
  line: number;
  what: string;
}

function moduleName(node: ts.Expression | undefined): string | null {
  return node && ts.isStringLiteralLike(node) && MODULES.has(node.text)
    ? node.text
    : null;
}

/** The runnable names one import clause brings in; empty when type-only. */
function valueBindings(clause: ts.ImportClause | undefined): string[] {
  // `import 'child_process'` runs nothing by itself but has no reason to be.
  if (!clause) return ['*'];
  if (clause.isTypeOnly) return [];
  const names: string[] = [];
  if (clause.name) names.push('default');
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) names.push('*');
  if (bindings && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      if (!element.isTypeOnly)
        names.push((element.propertyName ?? element.name).text);
    }
  }
  return names;
}

function calleeName(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

function hasTimeoutOption(call: ts.CallExpression): boolean {
  return call.arguments.some(
    argument =>
      ts.isObjectLiteralExpression(argument) &&
      argument.properties.some(
        property =>
          (ts.isPropertyAssignment(property) ||
            ts.isShorthandPropertyAssignment(property)) &&
          property.name.getText() === 'timeout'
      )
  );
}

function census(
  source: string,
  file: string
): { imports: Site[]; timeouts: Site[] } {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const imports: Site[] = [];
  const timeouts: Site[] = [];
  const at = (node: ts.Node, what: string): Site => ({
    file,
    what,
    line:
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1,
  });
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && moduleName(node.moduleSpecifier)) {
      for (const name of valueBindings(node.importClause))
        imports.push(at(node, name));
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      moduleName(node.moduleSpecifier)
    ) {
      imports.push(at(node, 're-export'));
    }
    if (ts.isCallExpression(node)) {
      const dynamic =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require');
      if (dynamic && moduleName(node.arguments[0])) {
        imports.push(at(node, '*'));
      }
      const name = calleeName(node);
      if (name && RUNS_A_PROCESS.test(name) && hasTimeoutOption(node)) {
        timeouts.push(at(node, name));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { imports, timeouts };
}

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.test(?:-support)?\.ts$|\.test\.[a-z-]+\.ts$|\.test-support\.ts$/.test(
        entry.name
      )
    ) {
      files.push(full);
    }
  }
  return files;
}

describe('unattended command ratchet (BUG-357)', () => {
  const found = new Map<string, { imports: Site[]; timeouts: Site[] }>();
  for (const file of sourceFiles(MAIN)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/child_process|\btimeout\b/.test(text)) continue;
    const relative = path.relative(MAIN, file).split(path.sep).join('/');
    found.set(relative, census(text, relative));
  }
  const describeSite = (site: Site) =>
    `electron/main/${site.file}:${site.line} \`${site.what}\``;

  it('finds no file that can start a process outside the owner and KNOWN_SPAWNERS', () => {
    const unlisted: string[] = [];
    for (const [file, { imports }] of found) {
      if (file === OWNER) continue;
      const allowed = KNOWN_SPAWNERS[file]?.imports ?? [];
      unlisted.push(
        ...imports
          .filter(site => !allowed.includes(site.what))
          .map(describeSite)
      );
    }
    const gone = Object.keys(KNOWN_SPAWNERS).filter(
      file => !found.get(file)?.imports.length
    );

    expect(
      { unlisted, gone },
      '`unlisted` brings `child_process` into a main-process file. A command ' +
        'that answers and exits goes through `runCommand` or `commandOutput` ' +
        'in `electron/main/unattended-command.ts` (a login-shell command ' +
        'through `runLoginShell`, which also plans the decision 0054 ' +
        'sandbox): they answer at a deadline whatever the process or its ' +
        'children do, and `execFile({ timeout })` does not. A long-lived ' +
        'child starts with `startCommand` and ends with `stopChildProcess`. ' +
        'Only a child the owner cannot hold is listed in KNOWN_SPAWNERS, ' +
        'with why. `gone` is listed but no longer imports it: delete its line.'
    ).toEqual({ unlisted: [], gone: [] });
  });

  it('finds no spawn or exec call that relies on Node’s own timeout', () => {
    const timeouts = [...found.values()].flatMap(entry =>
      entry.timeouts.map(describeSite)
    );
    expect(
      timeouts,
      'Node’s `timeout` option signals one process and keeps waiting for its ' +
        'pipes: it is not a deadline (ENG-016 D49). Use `runCommand`, whose ' +
        '`timeoutMs` kills the process group and answers.'
    ).toEqual([]);
  });
});

describe('the census recognises a process start by shape', () => {
  const read = (source: string) => census(source, 'fixture.ts');
  const imported = (source: string) =>
    read(source).imports.map(site => site.what);

  it('finds every way a runnable binding comes into scope', () => {
    expect(
      imported(`
        import { execFile, spawn as nodeSpawn } from 'child_process';
        import * as cp from 'node:child_process';
        import childProcess from 'child_process';
        export { exec } from 'node:child_process';
        const { execSync } = require('child_process');
        const later = await import('node:child_process');
      `)
    ).toEqual(['execFile', 'spawn', '*', 'default', 're-export', '*', '*']);
  });

  it('ignores type-only imports and other modules', () => {
    expect(
      imported(`
        import type { ChildProcess } from 'child_process';
        import { type ChildProcessWithoutNullStreams } from 'node:child_process';
        export type { SpawnOptions } from 'child_process';
        import { spawn } from 'node-pty';
        const fs = require('fs');
      `)
    ).toEqual([]);
  });

  it('finds a spawn or exec call that passes Node’s timeout, whatever it is called', () => {
    expect(
      read(`
        execFile(file, args, { timeout: 5000 }, done);
        await execFileAsync('fixture-tool', ['status'], { cwd, timeout });
        spawnProcess('ssh', args, { stdio: 'ignore', timeout: 1000 });
        child_process.exec('ls', { timeout: 1 });
      `).timeouts.map(site => site.what)
    ).toEqual(['execFile', 'execFileAsync', 'spawnProcess', 'exec']);
  });

  it('ignores a bound that is not Node’s, and calls that start nothing', () => {
    expect(
      read(`
        runCommand('fixture-tool', args, { label: 'fixture.log', timeoutMs: 5000, maxBuffer });
        socket.setTimeout(5000);
        fetch(url, { timeout: 5000 });
        spawn(file, args, { cwd, detached: true });
      `).timeouts
    ).toEqual([]);
  });
});
