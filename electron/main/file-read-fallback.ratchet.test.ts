/**
 * A failed read must never return the same value as an empty read.
 *
 * BUG-242 and BUG-245 were one defect in five readers: `try { readFile }
 * catch { return null }` turned a permission error, a half-saved file or a
 * comment the harness accepts into "no settings", which the operator saw as
 * "Sign-in required", "Source default" or "needs a configuration", and which
 * overwrote the last good observation. `readConfigFile` in
 * `@exawatt/core/server` is the one owner of that read now: it answers
 * missing, unreadable (with why) or ok, and never folds the second into the
 * first.
 *
 * This test is the ratchet. It finds every catch that swallows a file read
 * into an empty value under `electron/main` and `packages/core/src` (BUG-366),
 * compares the set with KNOWN_FALLBACKS below, and fails on a new one with the fix named, and on a
 * listed one that no longer exists.
 *
 * It finds them by SHAPE. A fallback is:
 *
 *   1. a `try` whose block calls `readFile`, `readdir`, `stat`, `lstat` or
 *      `fstat`, including sync forms, file handles and aliases, or a
 *      `.catch(...)` chained onto such a call;
 *   2. whose handler neither throws, nor names `ENOENT` (telling missing from
 *      failed is the fix), nor returns or assigns anything but an empty value:
 *      `null`, `undefined`, `false`, `''`, `0`, `[]`, `{}`, or nothing at all.
 *
 * A handler that returns `{ status: 'unreadable' }`, calls `failed(...)`, or
 * rethrows is a handler that reports the failure, and is not counted.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// @scans electron/main/**/*.ts packages/core/src/**/*.ts

const ROOT = path.resolve(__dirname, '../..');
const DIRECTORIES = ['electron/main', 'packages/core/src'];

/**
 * The fallbacks that stay, each with why. Keyed `file:function`; `count` when
 * one function holds several. Add one only when the empty value is the true
 * answer for a failed read, and say why; a harness or credential file never
 * qualifies, it goes through `readConfigFile`.
 */
const KNOWN_FALLBACKS: Record<string, { why: string; count?: number }> = {
  // Exawatt's own caches: a failed read costs a recompute, and nothing is
  // reported to the operator from the empty value. Exawatt state that holds
  // history (Session resume links, Claude plan history, the usage scan) is
  // not a cache: it reads through `readPersistedState` and is never written
  // over after a failed read (BUG-247).
  'electron/main/content-store.ts:list': {
    count: 2,
    why: 'eviction inventory only; an inaccessible cache directory or entry is left untouched',
  },
  'electron/main/content-store.ts:read': {
    why: 'content-addressed render cache; a miss re-renders the artifact',
  },
  'electron/main/content-store.ts:write': {
    count: 2,
    why: 'the dedupe read before a write; a failed read only costs a rewrite of identical bytes',
  },
  'electron/main/pty/conversation-catalog.ts:readCache': {
    why: 'summary cache; a failed read costs regenerating titles the next write drops, and the transcripts they summarize are untouched',
  },
  'electron/main/renderer-server.ts:hasWarmRendererCache': {
    why: 'a cold cache only chooses the slower extraction path',
  },

  // Harness history, where the empty answer degrades to a fuller scan.
  'electron/main/pty/conversation-catalog.ts:readIndex': {
    count: 2,
    why: 'Claude scans transcripts missing from the index; stat of an indexed transcript only contributes its size to a cache fingerprint',
  },
  'electron/main/pty/conversation-catalog.ts:entries': {
    why: 'HistoryScan retains the failed read and complete() reports it alongside readable siblings or throws on an empty history',
  },
  'electron/main/pty/conversation-catalog.ts:readText': {
    why: 'Grok scans retain failed file reads on HistoryScan and report them on complete(), even when there are no readable rows',
  },

  // Evidence and suggestions, where the fallback is itself the safe answer.
  'electron/main/atomic-json-file.ts:recoveryEvidence': {
    why: 'a damaged recovery marker still blocks writes, and the marker itself is revealed as the evidence',
  },
  'electron/main/pty/conversation-catalog.ts:launchDirectory': {
    why: 'a resume target is safe to offer only if it is verified to be a live directory in scope',
  },
  'electron/main/harness-events/codex-app-server.ts:fingerprintCodexBinary': {
    why: 'null is explicitly no verifiable cache fingerprint and invalidates a previously fingerprinted verdict',
  },
  'electron/main/ssh-tunnel.ts:defaultCanReadIdentityFile': {
    why: 'access predicate only, never reads key contents; a failed stat must deny use of that path',
  },
  'packages/core/src/consumption/node-fs.ts:readFrom': {
    why: 'null explicitly signals unreadable to the adapter and preserves its watermark; an empty read returns a non-null ConsumptionChunk',
  },

  // Best-effort startup residue and cleanup. None of these decide whether
  // user state exists or may be overwritten.
  'electron/main/harness-events/hook-settings-store.ts:initialize': {
    why: 'startup cleanup of expired per-launch files only; enumeration failure leaves them intact',
  },
  'electron/main/pty/login-shell.ts:prepareLoginShellScratchDir': {
    why: 'deletes old scratch files only; failure leaves the contents untouched and spawn checks the scratch directory independently',
  },
  'electron/main/pty/login-shell.ts:observedShellStartupArtifacts': {
    why: 'diagnostic list of observed scratch writes; if no writes could be observed, no attribution is made',
  },
  'electron/main/store-sweep.ts:remove': {
    why: 'the catch increments the sweep failure count and refuses to remove the unverified target',
  },
};

interface FallbackSite {
  file: string;
  owner: string;
  line: number;
}

const READ_CALLS = /^(?:readFile|readdir|[lf]?stat)(?:Sync)?$/;

function nameOf(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  )
    return expression.argumentExpression.text;
}

/** Collect explicit aliases too. A namespace import needs no special handling:
 *  `files.promises.stat()` already has the canonical method name. */
function readAliases(source: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /^(?:node:)?fs(?:\/promises)?$/.test(node.moduleSpecifier.text)
    ) {
      const names = node.importClause?.namedBindings;
      if (names && ts.isNamedImports(names)) {
        for (const specifier of names.elements) {
          if (
            !specifier.isTypeOnly &&
            specifier.propertyName &&
            READ_CALLS.test(specifier.propertyName.text)
          )
            aliases.add(specifier.name.text);
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isObjectBindingPattern(node.name)) {
        for (const { name, propertyName } of node.name.elements) {
          if (
            ts.isIdentifier(name) &&
            propertyName &&
            (ts.isIdentifier(propertyName) ||
              ts.isStringLiteralLike(propertyName)) &&
            READ_CALLS.test(propertyName.text)
          )
            aliases.add(name.text);
        }
      } else if (ts.isIdentifier(node.name)) {
        const read = nameOf(node.initializer);
        if (read && (READ_CALLS.test(read) || aliases.has(read)))
          aliases.add(node.name.text);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  return aliases;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isConstructorDeclaration(node)
  );
}

/** Does this subtree read a file? Nested functions count: a read inside a
 *  `map` callback is still guarded by the enclosing catch. */
function readsFile(node: ts.Node, aliases: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child)) {
      const name = nameOf(child.expression);
      if (
        name &&
        (READ_CALLS.test(name) ||
          (ts.isIdentifier(child.expression) && aliases.has(name)))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function isEmptyValue(expression: ts.Expression | undefined): boolean {
  if (!expression) return true;
  let value = expression;
  while (
    ts.isParenthesizedExpression(value) ||
    ts.isAsExpression(value) ||
    ts.isSatisfiesExpression(value) ||
    ts.isTypeAssertionExpression(value)
  ) {
    value = value.expression;
  }
  if (
    value.kind === ts.SyntaxKind.NullKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return true;
  }
  if (ts.isIdentifier(value) && value.text === 'undefined') return true;
  if (ts.isVoidExpression(value)) return true;
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    return value.text === '';
  }
  if (ts.isNumericLiteral(value)) return value.text === '0';
  if (ts.isArrayLiteralExpression(value)) return value.elements.length === 0;
  if (ts.isObjectLiteralExpression(value)) return value.properties.length === 0;
  return false;
}

/**
 * Does this handler body report the failure? It does if it throws, tells
 * `ENOENT` apart, or produces anything but an empty value. Nested functions
 * are not the handler's own control flow and are skipped.
 */
function reportsFailure(body: ts.Node): boolean {
  let reports = false;
  const visit = (node: ts.Node): void => {
    if (reports) return;
    if (node !== body && isFunctionLike(node)) return;
    if (ts.isThrowStatement(node)) reports = true;
    else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text === 'ENOENT'
    ) {
      reports = true;
    } else if (ts.isReturnStatement(node) && !isEmptyValue(node.expression)) {
      reports = true;
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      !isEmptyValue(node.right)
    ) {
      reports = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return reports;
}

/** An arrow with an expression body returns that expression. */
function handlerReportsFailure(handler: ts.Expression): boolean {
  if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) {
    if (!ts.isBlock(handler.body)) return !isEmptyValue(handler.body);
    return reportsFailure(handler.body);
  }
  // A named handler is someone else's decision; it is not counted.
  return true;
}

function ownerName(node: ts.Node): string {
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isFunctionDeclaration(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isGetAccessor(current) ||
        ts.isSetAccessor(current)) &&
      current.name
    ) {
      return current.name.getText();
    }
    if (ts.isConstructorDeclaration(current)) return 'constructor';
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      current.parent &&
      (ts.isVariableDeclaration(current.parent) ||
        ts.isPropertyDeclaration(current.parent) ||
        ts.isPropertyAssignment(current.parent)) &&
      current.parent.name
    ) {
      return current.parent.name.getText();
    }
  }
  return '<module>';
}

function findFileReadFallbacks(source: string, file: string): FallbackSite[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const sites: FallbackSite[] = [];
  const aliases = readAliases(sourceFile);
  const record = (node: ts.Node): void => {
    sites.push({
      file,
      owner: ownerName(node),
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
    });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isTryStatement(node) &&
      node.catchClause &&
      readsFile(node.tryBlock, aliases) &&
      !reportsFailure(node.catchClause.block)
    ) {
      record(node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length > 0 &&
      readsFile(node.expression.expression, aliases) &&
      !handlerReportsFailure(node.arguments[0])
    ) {
      record(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return sites;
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

function census(): FallbackSite[] {
  const sites: FallbackSite[] = [];
  for (const file of DIRECTORIES.flatMap(dir =>
    sourceFiles(path.join(ROOT, dir))
  )) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/\b(?:readFile|readdir|[lf]?stat)(?:Sync)?\b/.test(text)) continue;
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    sites.push(...findFileReadFallbacks(text, relative));
  }
  return sites;
}

describe('file-read fallback ratchet (BUG-242, BUG-245)', () => {
  it('finds no catch that turns a failed file read into an empty value outside KNOWN_FALLBACKS', () => {
    const counts = new Map<string, FallbackSite[]>();
    for (const site of census()) {
      const key = `${site.file}:${site.owner}`;
      counts.set(key, [...(counts.get(key) ?? []), site]);
    }
    const unlisted: string[] = [];
    for (const [key, found] of counts) {
      const listed = KNOWN_FALLBACKS[key];
      if (!listed || found.length > (listed.count ?? 1)) {
        unlisted.push(
          ...found.map(site => `${site.file}:${site.line} \`${site.owner}\``)
        );
      }
    }
    const gone = Object.entries(KNOWN_FALLBACKS)
      .filter(([key, listed]) => {
        const count = counts.get(key)?.length ?? 0;
        return count < (listed.count ?? 1);
      })
      .map(([key]) => key);

    expect(
      { unlisted, gone },
      '`unlisted` swallows a failed file read into an empty value, so a ' +
        'permission error or a half-written file reads exactly like no file. ' +
        'Read through `readConfigFile`/`readConfigFileSync` from ' +
        '`@exawatt/core/server` and handle `unreadable` separately from ' +
        '`missing`; or tell `ENOENT` apart and report the rest. If the empty ' +
        'value is genuinely the right answer for a failed read, list it in ' +
        'KNOWN_FALLBACKS with why. `gone` is listed but no longer found: ' +
        'delete its line, or list the new name if you renamed it.'
    ).toEqual({ unlisted: [], gone: [] });
  });
});

describe('the census recognises a fallback by shape', () => {
  const owners = (source: string) =>
    findFileReadFallbacks(source, 'fixture.ts').map(site => site.owner);

  it('finds a catch that returns an empty value, whatever it is called', () => {
    expect(
      owners(`
        function readSettings(file) {
          try {
            return JSON.parse(fs.readFileSync(file, 'utf8'));
          } catch {
            return null;
          }
        }
        async function readList(file) {
          try {
            return JSON.parse(await fs.promises.readFile(file, 'utf8'));
          } catch (error) {
            log(error);
            return [];
          }
        }
        const readFlags = async file => {
          let flags = { on: true };
          try {
            flags = JSON.parse(await readFile(file, 'utf8'));
          } catch {
            // absent is the normal case
          }
          return flags;
        };
      `)
    ).toEqual(['readSettings', 'readList', 'readFlags']);
  });

  it('finds a promise catch that answers an empty value', () => {
    expect(
      owners(`
        function readToken(file) {
          return fs.promises.readFile(file, 'utf8').catch(() => null);
        }
      `)
    ).toEqual(['readToken']);
  });

  it('guards directory and metadata reads, including imports, local aliases and sync variants', () => {
    expect(
      owners(`
      import { readdir as list, stat as inspect } from 'node:fs/promises';
      import { readFileSync as read, statSync as sync } from 'fs';
      const { readdirSync: entries } = require('node:fs');
      const metadata = fs.promises.stat;
      function a(path) { return list(path).catch(() => []); }
      function b(path) { return inspect(path).catch(() => false); }
      function c(path) { try { return read(path); } catch { return ''; } }
      function d(path) { try { return sync(path); } catch { return null; } }
      function e(path) { try { return entries(path); } catch { return []; } }
      function f(path) { return metadata(path).then(s => s.size).catch(() => 0); }
      function g(path) { return fs.promises['readdir'](path).catch(() => []); }
      function h(handle) { return handle.stat().catch(() => null); }
      function i(path) { try { return fs.lstatSync(path); } catch { return; } }
      function j(fd) { try { return fs.fstatSync(fd); } catch { return; } }
    `)
    ).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
  });

  it('leaves unrelated imports and missing-only fallbacks alone', () => {
    expect(
      owners(`
      import { stat as sample } from 'telemetry';
      function telemetry() { return sample().catch(() => 0); }
      function names(path) {
        try { return fs.readdirSync(path); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      }
    `)
    ).toEqual([]);
  });

  it('ignores handlers that report the failure', () => {
    expect(
      owners(`
        function a(file) {
          try {
            return fs.readFileSync(file, 'utf8');
          } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
          }
        }
        function b(file) {
          try {
            return { status: 'ok', value: fs.readFileSync(file, 'utf8') };
          } catch {
            return { status: 'unreadable' };
          }
        }
        function c(file) {
          try {
            fs.readFileSync(file, 'utf8');
          } catch {
            return failed('unreadable-config');
          }
        }
        function d(file) {
          try {
            compute();
          } catch {
            return null;
          }
        }
      `)
    ).toEqual([]);
  });
});
