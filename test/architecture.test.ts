import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import {builtinModules} from 'module';
import * as path from 'path';

import * as ts from 'typescript';
import * as yaml from 'yaml';

import {Database} from '../db';
import {createServerApp} from '../server';
import * as ratings from '../server/ratings';
import * as fmt from '../static/ui/format';
import {ROOT, root} from '../static/util';

const SOURCE_DIRS = ['arena', 'db', 'server', 'static', 'teams', 'tools'];
const TSCONFIG_DIRS = [...SOURCE_DIRS, 'test'];

function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || full.startsWith(root('teams', 'pkmn_stuff'))) {
        continue;
      }
      out.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function listTsFiles(dirs: string[]): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(...walkFiles(root(dir), f => /\.(?:ts|tsx)$/.test(f)));
  }
  return out.sort();
}

function listTrackedFiles(): string[] {
  const stdout = execFileSync('git', ['ls-files'], {cwd: ROOT, encoding: 'utf8'});
  return stdout.split('\n').map(l => l.trim()).filter(Boolean);
}

const PROD_SOURCE_DIRS = ['arena', 'db', 'server', 'static', 'teams'];
const PROD_TOOL_FILES = [
  root('tools', 'cli.ts'),
  root('tools', 'pkmn.ts'),
  root('tools', 'setup.ts'),
];

function listProdTsFiles(): string[] {
  return [...listTsFiles(PROD_SOURCE_DIRS), ...PROD_TOOL_FILES].sort();
}

function collectModuleSpecifiers(file: string): string[] {
  const specs: string[] = [];
  const src = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return specs;
}

describe('repository architecture invariants', () => {
  test('production tsconfig.build.json files never import devDependencies or undeclared packages',
    () => {
      const pkg = JSON.parse(fs.readFileSync(root('package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const teamsPkg = JSON.parse(
        fs.readFileSync(root('teams', 'package.json'), 'utf8')
      ) as {dependencies?: Record<string, string>};
      const builtins = new Set(builtinModules);
      const prodDeps = new Set([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(teamsPkg.dependencies ?? {}),
      ]);
      const devDeps = new Set(Object.keys(pkg.devDependencies ?? {}));
      const violations: string[] = [];
      for (const file of listProdTsFiles()) {
        for (const spec of collectModuleSpecifiers(file)) {
          if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) continue;
          const pkgName = spec.startsWith('@')
            ? spec.split('/').slice(0, 2).join('/')
            : spec.split('/')[0];
          if (builtins.has(spec) || builtins.has(pkgName)) continue;
          if (devDeps.has(pkgName)) {
            violations.push(`${path.relative(ROOT, file)} imports devDependency '${spec}'`);
          } else if (!prodDeps.has(pkgName)) {
            violations.push(`${path.relative(ROOT, file)} imports undeclared package '${spec}'`);
          }
        }
      }
      expect(violations).toEqual([]);
    });

  test('no TypeScript file disables no-shadow, no-floating-promises, or no-misused-promises',
    () => {
      const bannedRe = new RegExp(
        'eslint-disable[^\\n]*\\b(?:@typescript-eslint/)?' +
        '(?:no-shadow|no-floating-promises|no-misused-promises)\\b'
      );
      const violations: string[] = [];
      for (const file of listTsFiles(TSCONFIG_DIRS)) {
        if (file === root('test', 'architecture.test.ts')) continue;
        const text = fs.readFileSync(file, 'utf8');
        if (bannedRe.test(text)) {
          violations.push(path.relative(ROOT, file));
        }
      }
      expect(violations).toEqual([]);
    });

  test('git-tracked filenames use kebab-case without underscores outside external data', () => {
    const exemptPrefixes = ['teams/pkmn_stuff', '.github/ISSUE_TEMPLATE/'];
    const violations = listTrackedFiles().filter(
      rel => !exemptPrefixes.some(p => rel.startsWith(p)) && rel.includes('_')
    );
    expect(violations).toEqual([]);
  });

  test('git-tracked code and schema filenames never use "bot"', () => {
    const botPathRe = /(?:^|[/.-])bots?(?:[/.-]|$)/i;
    const violations = listTrackedFiles().filter(rel => botPathRe.test(rel));
    expect(violations).toEqual([]);
  });

  test('db/ modules map 1-to-1 to db/schema/*.sql without db/types.ts', () => {
    const tsMods = fs.readdirSync(root('db'))
      .filter(f => f.endsWith('.ts') && f !== 'index.ts')
      .map(f => f.slice(0, -3))
      .sort();
    const sqlSchemas = fs.readdirSync(root('db', 'schema'))
      .filter(f => f.endsWith('.sql') && f !== 'schema-migrations.sql')
      .map(f => f.slice(0, -4))
      .sort();
    expect(tsMods).not.toContain('types');
    expect(tsMods).toEqual(sqlSchemas);
  });

  test('arena/db/ modules map 1-to-1 to arena/db/schema/*.sql without types.ts', () => {
    const tsMods = fs.readdirSync(root('arena', 'db'))
      .filter(f => f.endsWith('.ts') && f !== 'index.ts')
      .map(f => f.slice(0, -3))
      .sort();
    const sqlSchemas = fs.readdirSync(root('arena', 'db', 'schema'))
      .filter(f => f.endsWith('.sql') && f !== 'schema-migrations.sql')
      .map(f => f.slice(0, -4))
      .sort();
    expect(tsMods).not.toContain('types');
    expect(tsMods).toEqual(sqlSchemas);
  });

  test('SQL migrations follow NNNN-kebab-case.sql numbering', () => {
    const re = /^\d{4}-[a-z0-9-]+\.sql$/;
    for (const dir of [root('db', 'migration'), root('arena', 'db', 'migration')]) {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
      for (const file of files) {
        expect(re.test(file)).toBe(true);
      }
    }
  });

  test('SQL schemas and migrations never bake DEFAULT into version TEXT NOT NULL', () => {
    const sqlDirs = [
      root('db', 'schema'),
      root('db', 'migration'),
      root('arena', 'db', 'schema'),
      root('arena', 'db', 'migration'),
    ];
    const violations: string[] = [];
    for (const dir of sqlDirs) {
      for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql'))) {
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        if (/\bversion\s+TEXT\s+NOT\s+NULL\s+DEFAULT\b/i.test(text)) {
          violations.push(path.relative(ROOT, path.join(dir, file)));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('SQL schema DDL never uses "bot" identifiers', () => {
    const schemaDirs = [root('db', 'schema'), root('arena', 'db', 'schema')];
    const violations: string[] = [];
    for (const dir of schemaDirs) {
      for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql'))) {
        const text = fs.readFileSync(path.join(dir, file), 'utf8')
          .replace(/--[^\n]*/g, '')
          .replace(/\/\*[\s\S]*?\*\//g, '');
        if (/(?:^|[^a-z0-9])(?:[a-z0-9_]*_)?bots?(?:_[a-z0-9_]*)?(?:$|[^a-z0-9])/i.test(text)) {
          violations.push(path.relative(ROOT, path.join(dir, file)));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('SQL schema DDL never uses abbreviated _ms/_sec/_enc columns', () => {
    const schemaDirs = [root('db', 'schema'), root('arena', 'db', 'schema')];
    const violations: string[] = [];
    for (const dir of schemaDirs) {
      for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql'))) {
        const text = fs.readFileSync(path.join(dir, file), 'utf8')
          .replace(/--[^\n]*/g, '')
          .replace(/\/\*[\s\S]*?\*\//g, '');
        if (/\b[a-z0-9_]+_(?:ms|sec|enc)\b/i.test(text)) {
          violations.push(path.relative(ROOT, path.join(dir, file)));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('exported db/ and arena/db/ interfaces translate SQLite NULL to undefined', () => {
    const violations: string[] = [];
    for (const dir of ['db', 'arena/db']) {
      for (const file of fs.readdirSync(root(dir)).filter(f => f.endsWith('.ts'))) {
        const full = root(dir, file);
        const src = ts.createSourceFile(
          full,
          fs.readFileSync(full, 'utf8'),
          ts.ScriptTarget.Latest,
          true
        );
        for (const stmt of src.statements) {
          if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) continue;
          const exported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
          if (!exported) continue;
          let hasNull = false;
          const visit = (node: ts.Node) => {
            if (node.kind === ts.SyntaxKind.NullKeyword) hasNull = true;
            ts.forEachChild(node, visit);
          };
          visit(stmt);
          if (hasNull) {
            violations.push(`${dir}/${file}: export ${stmt.name.text}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('exported TypeScript interface properties spell out Millis and Seconds', () => {
    const violations: string[] = [];
    for (const file of listTsFiles(SOURCE_DIRS)) {
      const src = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true
      );
      for (const stmt of src.statements) {
        if (!ts.isInterfaceDeclaration(stmt)) continue;
        const exported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!exported) continue;
        for (const member of stmt.members) {
          if (
            ts.isPropertySignature(member) &&
            ts.isIdentifier(member.name) &&
            /(?:Ms|Sec)$/.test(member.name.text)
          ) {
            violations.push(`${path.relative(ROOT, file)}: ${stmt.name.text}.${member.name.text}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('shared static/util.tsx helpers are not re-defined across source modules', () => {
    const sharedRe = /export\s+(?:const|function)\s+(?:ROOT|root|slugify|toID|escapeHtml)\b/;
    const allowed = new Set([
      root('static', 'util.tsx'),
      root('static', 'dom.ts'),
      root('static', 'ui', 'format.tsx'),
    ]);
    const violations: string[] = [];
    for (const file of listTsFiles(SOURCE_DIRS)) {
      if (allowed.has(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      const buildDirCheck = "path.basename(path.dirname(__dirname)) === 'build'";
      if (sharedRe.test(text) || text.includes(buildDirCheck)) {
        violations.push(path.relative(ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  test('config/ladders.yml omits redundant min: keys', () => {
    const ladders = yaml.parse(
      fs.readFileSync(root('config', 'ladders.yml'), 'utf8')
    ) as Array<Record<string, unknown>>;
    expect(Array.isArray(ladders)).toBe(true);
    for (const ladder of ladders) {
      expect(ladder.min).toBeUndefined();
    }
  });

  test('stylesheets contain no thick left-hand accent fingernail borders', () => {
    const cssFiles = [
      ...walkFiles(root('static', 'style'), f => f.endsWith('.css')),
      ...walkFiles(root('tools'), f => f.endsWith('.css')),
    ];
    const violations: string[] = [];
    for (const file of cssFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (/border-left:\s*[2-9]\d*px\b/i.test(text)) {
        violations.push(path.relative(ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  test('config/nginx.conf quotes regexes containing brace quantifiers', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    const lines = conf.split('\n');
    const unquotedBraceLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (/(?:^|\s)~\*?\s*[^"'\s]*\{\d/.test(trimmed)) {
        unquotedBraceLines.push(`line ${i + 1}: ${trimmed}`);
      }
    }
    expect(unquotedBraceLines).toEqual([]);
  });

  test('config/nginx.conf routes maintenance error_page to a named @location', () => {
    const conf = fs.readFileSync(root('config', 'nginx.conf'), 'utf8');
    expect(conf).toContain('error_page 552 =503 @maintenance_html;');
  });

  test('systemd units avoid shell braced-var expansion inside ExecStart=', () => {
    const services = fs.readdirSync(root('config')).filter(f => f.endsWith('.service')).sort();
    expect(services.length).toBeGreaterThan(0);
    for (const file of services) {
      const content = fs.readFileSync(root('config', file), 'utf8');
      const execLines = content.split('\n').filter(l => /^\s*ExecStart=/.test(l));
      for (const line of execLines) {
        expect(line).not.toMatch(/\$\{[a-z_][a-z0-9_]*\}/i);
      }
    }
  });

  test('systemd units invoking build/tools/pkmn under ProtectSystem=strict set WorkingDirectory',
    () => {
      const services = fs.readdirSync(root('config')).filter(f => f.endsWith('.service')).sort();
      const missing: string[] = [];
      for (const file of services) {
        const content = fs.readFileSync(root('config', file), 'utf8');
        if (
          content.includes('ProtectSystem=strict') &&
          content.includes('build/tools/pkmn') &&
          !/^\s*WorkingDirectory=\/var\/lib\/pkmn\b/m.test(content)
        ) {
          missing.push(file);
        }
      }
      expect(missing).toEqual([]);
    });

  test('static/llms.txt stays aligned with core quantitative limits in static/rules.dj', () => {
    const rules = fs.readFileSync(root('static', 'rules.dj'), 'utf8');
    const llms = fs.readFileSync(root('static', 'llms.txt'), 'utf8');
    const coreTokens = [
      '14 GiB', '500 MiB', '4 GB', '14-day', '14336', '256', 'Metal 4.1',
      '20 distinct', '25,000', '32 OCI layers',
    ];
    for (const token of coreTokens) {
      expect(rules).toContain(token);
      expect(llms).toContain(token);
    }
  });

  test('static non-SQLite pages do not expose .json mirrors', async () => {
    const db = new Database(':memory:');
    const handle = createServerApp({
      db,
      publicDir: root('public'),
      enableDiscord: false,
      enableMonitors: false,
      armWatchdogOnStart: false,
    });
    await new Promise<void>(resolve => handle.app.listen(0, '127.0.0.1', resolve));
    const addr = (handle.app.server as http.Server).address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      for (const route of [
        '/projects.json', '/glossary.json', '/research.json', '/arena/rules.json',
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${route}`);
        expect(res.status).toBe(404);
      }
    } finally {
      handle.close();
      await new Promise<void>(resolve => (handle.app.server as http.Server).close(() => resolve()));
      db.close();
    }
  });

  test('server HTML 403/404 responses use generic renderErrorPage instead of custom pages', () => {
    const violations: string[] = [];
    for (const file of listTsFiles(['server'])) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (/\bsendHtml\s*\(\s*res\s*,\s*(?:403|404)\b/.test(lines[i])) {
          const windowText = lines.slice(i, i + 3).join(' ');
          if (!windowText.includes('renderErrorPage')) {
            violations.push(`${path.relative(ROOT, file)}:${i + 1}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('server Map caches are strictly mtime-keyed static asset parsers or reference pools', () => {
    const allowed = new Set([root('server', 'teams.ts')]);
    const violations: string[] = [];
    for (const file of listTsFiles(['server'])) {
      if (allowed.has(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (/\bconst\s+\w*cache\w*\s*=\s*new\s+Map\b/i.test(lines[i])) {
          const decl = lines.slice(i, i + 4).join(' ');
          if (!decl.includes('mtimeMs')) {
            violations.push(`${path.relative(ROOT, file)}:${i + 1}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('db/ modules never import server HTTP, SSR, or UI modules', () => {
    const allowedServerModules = new Set(['ratings', 'smogon']);
    const violations: string[] = [];
    for (const dir of ['db', 'arena/db']) {
      for (const file of fs.readdirSync(root(dir)).filter(f => f.endsWith('.ts'))) {
        const full = root(dir, file);
        const src = ts.createSourceFile(
          full,
          fs.readFileSync(full, 'utf8'),
          ts.ScriptTarget.Latest,
          true
        );
        for (const stmt of src.statements) {
          if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
            const spec = stmt.moduleSpecifier.text;
            const m = /\/server(?:\/([^/]+))?$/.exec(spec);
            if (!m) continue;
            const target = m[1];
            if (dir === 'arena/db' && file === 'outbox.ts' && target === 'arena') continue;
            if (!target || !allowedServerModules.has(target)) {
              violations.push(`${dir}/${file} imports '${spec}'`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('TSX views avoid hardcoded static inline style string attributes', () => {
    const violations: string[] = [];
    for (const file of listTsFiles(['server', 'static']).filter(f => f.endsWith('.tsx'))) {
      const src = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX
      );
      const visit = (node: ts.Node) => {
        if (
          ts.isJsxAttribute(node) &&
          node.name.getText() === 'style' &&
          node.initializer &&
          ts.isStringLiteral(node.initializer)
        ) {
          const line = src.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(`${path.relative(ROOT, file)}:${line}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(src);
    }
    expect(violations).toEqual([]);
  });

  test('db/, arena/, and server/ module graphs contain zero runtime circular imports', () => {
    const findCycles = (dir: string): string[] => {
      const files = walkFiles(root(dir), f => /\.(?:ts|tsx)$/.test(f));
      const dirAbs = root(dir);
      const graph = new Map<string, string[]>();
      for (const f of files) {
        const src = ts.createSourceFile(
          f,
          fs.readFileSync(f, 'utf8'),
          ts.ScriptTarget.Latest,
          true,
          f.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        );
        const deps: string[] = [];
        for (const stmt of src.statements) {
          if (
            (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
            stmt.moduleSpecifier &&
            ts.isStringLiteral(stmt.moduleSpecifier)
          ) {
            if (ts.isImportDeclaration(stmt) && stmt.importClause?.isTypeOnly) continue;
            const spec = stmt.moduleSpecifier.text;
            if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
            const base = path.resolve(path.dirname(f), spec);
            const hit = [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
              .find(c => fs.existsSync(c));
            if (hit?.startsWith(`${dirAbs}${path.sep}`)) deps.push(hit);
          }
        }
        graph.set(f, deps);
      }
      const cycles: string[] = [];
      const state = new Map<string, 1 | 2>();
      const stack: string[] = [];
      const dfs = (u: string) => {
        state.set(u, 1);
        stack.push(u);
        for (const v of graph.get(u) ?? []) {
          if (state.get(v) === 1) {
            cycles.push(
              stack.slice(stack.indexOf(v)).concat(v)
                .map(p => path.relative(ROOT, p))
                .join(' -> ')
            );
          } else if (!state.has(v)) {
            dfs(v);
          }
        }
        stack.pop();
        state.set(u, 2);
      };
      for (const f of graph.keys()) {
        if (!state.has(f)) dfs(f);
      }
      return cycles;
    };
    expect([...findCycles('db'), ...findCycles('arena'), ...findCycles('server')]).toEqual([]);
  });

  test('static TSX style attributes avoid static object literals', () => {
    const isStaticValue = (node: ts.Expression): boolean => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isNumericLiteral(node)
      ) {
        return true;
      }
      return ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand);
    };
    const violations: string[] = [];
    for (const file of listTsFiles(['server', 'static'])) {
      if (!file.endsWith('.tsx')) continue;
      const src = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX
      );
      const visit = (node: ts.Node) => {
        if (
          ts.isJsxAttribute(node) &&
          node.name.getText() === 'style' &&
          node.initializer &&
          ts.isJsxExpression(node.initializer) &&
          node.initializer.expression &&
          ts.isObjectLiteralExpression(node.initializer.expression)
        ) {
          const props = node.initializer.expression.properties;
          if (
            props.length > 0 &&
            props.every(p => ts.isPropertyAssignment(p) && isStaticValue(p.initializer))
          ) {
            const line = src.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            violations.push(`${path.relative(ROOT, file)}:${line}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(src);
    }
    expect(violations).toEqual([]);
  });

  test('client and server RANKED_MAX_SE constants match exactly', () => {
    expect(fmt.RANKED_MAX_SE).toBe(ratings.RANKED_MAX_SE);
  });

  test('non-E2E unit tests avoid multi-clause grab-bag descriptions with repeated "and"', () => {
    const violations: string[] = [];
    for (const file of listTsFiles(['test'])) {
      if (file.endsWith('e2e.test.ts')) continue;
      const src = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true
      );
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'test' &&
          node.arguments.length >= 2 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const title = node.arguments[0].text;
          const conjunctions = title.match(/\b(?:and|&)\b/gi) ?? [];
          if (conjunctions.length >= 2) {
            const line = src.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            violations.push(`${path.relative(ROOT, file)}:${line}: ${title}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(src);
    }
    expect(violations).toEqual([]);
  });
});
