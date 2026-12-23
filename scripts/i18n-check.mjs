#!/usr/bin/env node
// Translation checks for the panel (`pnpm i18n:check`). No dependencies of
// its own: the TypeScript compiler the panel already has parses the sources.
//
//   node scripts/i18n-check.mjs [--verbose] [--locale <code>] [--pending [<file>]]
//
// Errors (exit code 1):
//   - invalid JSON, duplicate keys, a value that is not a string
//   - invalid syntax in a message: unbalanced {{ }}, unclosed <tag>
//   - a key missing from a locale marked `complete` in src/i18n/locales.ts
//   - an unexpected key (not in English) in any locale
//   - interpolation: a {{variable}} English does not have, a missing one,
//     or <tags> that differ from English
//   - a hard-coded user-facing string, a Turkish character or a hard-coded
//     locale (toLocaleString('tr-TR'); use src/i18n/format.ts) in a source
//     file that is translated (no `i18n-pending` marker)
// Warnings (reported, exit code 0):
//   - keys missing from a partial (community) locale; English fills in
//   - English keys no source file seems to use
//   - hard-coded strings in files still marked `// i18n-pending: <ns>`
//   - Turkish characters in comments of translated files
//   - server error codes without an errors:<CODE> translation
//
// Exemptions: a line with an `i18n-ignore` comment (or after an
// `i18n-ignore-next-line` comment), and apps/panel/i18n-allowlist.json
// (technical strings and product names that are the same in every language).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PANEL = path.join(ROOT, 'apps/panel');
const SRC = path.join(PANEL, 'src');
const LOCALES_DIR = path.join(SRC, 'locales');
const ALLOWLIST = path.join(PANEL, 'i18n-allowlist.json');
// The server's error catalog: code -> English template (apps/server/src/lib/errors.ts).
const SERVER_ERRORS = path.join(ROOT, 'apps/server/src/locales/en/errors.json');

const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
const ONLY_LOCALE = args.includes('--locale') ? args[args.indexOf('--locale') + 1] : null;
// --pending [path part]: list the strings of the pending files (those whose path contains it).
const SHOW_PENDING = args.includes('--pending');
const PENDING_FILTER =
  SHOW_PENDING && args[args.indexOf('--pending') + 1]?.startsWith('--') === false
    ? args[args.indexOf('--pending') + 1]
    : '';
const LIST_LIMIT = VERBOSE ? Infinity : 15;

const ts = createRequire(path.join(PANEL, 'package.json'))('typescript');

const errors = [];
const warnings = [];
const err = (section, msg) => errors.push({ section, msg });
const warn = (section, msg) => warnings.push({ section, msg });
const rel = (p) => path.relative(ROOT, p);

// ------------------------------------------------------------ locales config

async function loadLocaleConfig() {
  const file = path.join(SRC, 'i18n/locales.ts');
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out).toString('base64')}`);
  return { locales: mod.LOCALES, defaultLocale: mod.DEFAULT_LOCALE };
}

// ------------------------------------------------------------ JSON with duplicate detection

/** Parses JSON like JSON.parse, but reports duplicate keys and positions. */
function parseJsonStrict(text, file) {
  let i = 0;
  const dups = [];
  const lineOf = (pos) => text.slice(0, pos).split('\n').length;
  const fail = (msg) => {
    throw new Error(`${msg} at line ${lineOf(i)}`);
  };
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const str = () => {
    const start = i;
    if (text[i] !== '"') fail('expected a string');
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail('unterminated string');
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = (pathKey) => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj = {};
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        const keyPos = i;
        const k = str();
        if (Object.hasOwn(obj, k)) dups.push({ key: pathKey ? `${pathKey}.${k}` : k, line: lineOf(keyPos) });
        ws();
        if (text[i] !== ':') fail('expected ":"');
        i++;
        obj[k] = value(pathKey ? `${pathKey}.${k}` : k);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        fail('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const arr = [];
      ws();
      if (text[i] === ']') {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value(pathKey));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return arr;
        }
        fail('expected "," or "]"');
      }
    }
    if (c === '"') return str();
    const m = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (!m) fail('unexpected token');
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const data = value('');
  ws();
  if (i < text.length) fail('unexpected content after the JSON value');
  // Cross-check with the real parser (escapes, numbers).
  JSON.parse(text);
  return { data, dups, file };
}

/** { 'a.b.c': 'text' } from nested objects; non-string leaves are reported. */
function flatten(obj, file, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.set(key, v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, file, key, out);
    else err('syntax', `${rel(file)}: "${key}" must be a string or an object of strings`);
  }
  return out;
}

function readLocaleDir(code) {
  const dir = path.join(LOCALES_DIR, code);
  const out = new Map(); // ns -> Map(key -> value)
  if (!fs.existsSync(dir)) return out;
  for (const f of fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const file = path.join(dir, f);
    try {
      const { data, dups } = parseJsonStrict(fs.readFileSync(file, 'utf8'), file);
      for (const d of dups) err('duplicates', `${rel(file)}:${d.line}: duplicate key "${d.key}"`);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        err('syntax', `${rel(file)}: the file must hold one JSON object`);
        continue;
      }
      out.set(f.slice(0, -5), flatten(data, file));
    } catch (e) {
      err('syntax', `${rel(file)}: invalid JSON: ${e.message}`);
    }
  }
  return out;
}

// ------------------------------------------------------------ messages

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

/** Interpolation variables, nesting and tags of one message, plus syntax problems. */
function analyze(msg) {
  const problems = [];
  const vars = new Set();
  const tags = [];
  const opens = (msg.match(/\{\{/g) ?? []).length;
  const closes = (msg.match(/\}\}/g) ?? []).length;
  if (opens !== closes) problems.push('unbalanced {{ }}');
  for (const m of msg.matchAll(/\{\{(.*?)\}\}/g)) {
    const inner = m[1].trim().replace(/^-\s*/, '');
    const name = inner.split(',')[0].trim();
    if (!/^[A-Za-z_$][\w$.]*$/.test(name)) problems.push(`invalid variable "{{${m[1]}}}"`);
    else vars.add(name);
  }
  for (const m of msg.matchAll(/\$t\(([^)]*)\)/g)) vars.add(`$t(${m[1].split(',')[0].trim()})`);
  // Tags for <Trans>: <0>…</0>, <b>…</b>, <br/>.
  const stack = [];
  for (const m of msg.matchAll(/<(\/?)([A-Za-z0-9]+)\s*(\/?)>/g)) {
    const [, close, name, self] = m;
    if (self) tags.push(`<${name}/>`);
    else if (!close) stack.push(name);
    else if (stack.pop() !== name) problems.push(`tag </${name}> does not match`);
    else tags.push(`<${name}>`);
  }
  if (stack.length) problems.push(`unclosed tag <${stack.join('>, <')}>`);
  return { vars, tags: tags.sort().join(' '), problems };
}

function pluralCategories(code) {
  try {
    return new Set(new Intl.PluralRules(code).resolvedOptions().pluralCategories);
  } catch {
    return new Set(['one', 'other']);
  }
}

// ------------------------------------------------------------ source scan

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (p !== LOCALES_DIR) walk(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const TURKISH = /[ğüşıöçİĞÜŞÖÇ]/;
const LOCALE_TAG = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
// Attributes and object properties whose string value is shown to people.
const USER_ATTRS = new Set([
  'title',
  'placeholder',
  'aria-label',
  'aria-description',
  'aria-roledescription',
  'aria-valuetext',
  'alt',
  'label',
  'hint',
  'desc',
  'description',
  'subtitle',
  'confirm',
  'saveLabel',
  'noun',
  'stopNote',
  'tooltip',
  'heading',
  'emptyText',
  'message',
  'text',
  'caption',
]);
const USER_PROPS = new Set([...USER_ATTRS, 'body', 'tag', 'help', 'group', 'error', 'detail', 'sub', 'unit', 'note']);
// Calls whose string argument is shown: setError('…'), alert('…').
const USER_CALLS = /^(set(Error|Err|Msg|Message|Notice|Saved|Info|Warning|Done|Status|Note)|alert|confirm|prompt)$/;

/** Does this string read like words for people (not a key, id, class, URL…)? */
function looksLikeText(s) {
  const t = s.replace(/\$\{[^}]*\}/g, ' ').trim();
  if (!/\p{L}/u.test(t)) return false;
  if (TURKISH.test(t)) return true;
  if (/^(https?:|mailto:|\/|\.\/|#|[\w-]+\.(com|dev|io|test|example)\b)/i.test(t)) return false;
  if (/^[\w.-]+:[\w.-]+$/.test(t)) return false; // ns:key
  if (/^[\p{Lu}\d_]+$/u.test(t)) return false; // SMTP, MCP, API_KEY
  if (/\s/.test(t) && /\p{L}{2,}/u.test(t)) return true; // two words
  return /^\p{Lu}\p{Ll}+/u.test(t); // a capitalised word
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST)) return { strings: new Set(), patterns: [], files: new Set() };
  const a = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8'));
  return {
    strings: new Set(a.strings ?? []),
    patterns: (a.patterns ?? []).map((p) => new RegExp(p, 'u')),
    files: new Set(a.files ?? []),
  };
}

function scanSources(allow) {
  const literals = new Set(); // every string literal (for the unused-key check)
  const prefixes = []; // template literal heads: `ns:prefix.${…}`
  const fileNs = []; // { namespaces, literals } per file
  const findings = []; // { file, line, text, kind, pending }
  const commentFindings = [];
  const pendingFiles = new Map(); // file -> namespace
  for (const file of walk(SRC)) {
    const relFile = path.relative(PANEL, file);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const pending = /i18n-pending:\s*([\w-]+)/.exec(text);
    if (pending) pendingFiles.set(relFile, pending[1]);
    const skipFile = allow.files.has(relFile);
    const ignored = (line) =>
      /i18n-ignore(?!-next-line)/.test(lines[line - 1] ?? '') || /i18n-ignore-next-line/.test(lines[line - 2] ?? '');
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const namespaces = new Set();
    const local = new Set();
    const seen = new Set();
    const report = (node, value, kind) => {
      const line = lineOf(node);
      const key = `${node.getStart(sf)}`;
      if (seen.has(key) || skipFile || ignored(line)) return;
      const v = value.replace(/\s+/g, ' ').trim();
      if (allow.strings.has(v) || allow.patterns.some((p) => p.test(v))) return;
      seen.add(key);
      findings.push({ file: relFile, line, text: v, kind, pending: !!pending });
    };
    const staticText = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
      if (ts.isTemplateExpression(node))
        return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('${}');
      return null;
    };
    const propName = (n) =>
      n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n)) ? n.text : n?.getText(sf);
    const isTCall = (node) => {
      const p = node.parent;
      if (!p || !ts.isCallExpression(p) || p.arguments[0] !== node) return false;
      const callee = p.expression.getText(sf);
      return /(^|\.)t$/.test(callee) || callee === 'i18n.exists';
    };
    const checkValue = (node, kind) => {
      const v = staticText(node);
      if (v !== null && looksLikeText(v)) report(node, v, kind);
    };
    const visit = (node) => {
      // Literals: keys in use, and Turkish characters anywhere.
      const v = staticText(node);
      if (v !== null) {
        if (ts.isTemplateExpression(node)) prefixes.push({ prefix: node.head.text, file: relFile });
        else {
          literals.add(v);
          local.add(v);
        }
        if (TURKISH.test(node.getText(sf)) && !isTCall(node)) report(node, v, 'turkish');
      }
      if (ts.isJsxText(node)) {
        const t = node.getText(sf).trim();
        if (t && /\p{L}/u.test(t) && !allow.strings.has(t.replace(/\s+/g, ' '))) report(node, t, 'jsx-text');
      } else if (ts.isJsxAttribute(node) && node.initializer) {
        const name = propName(node.name);
        if (name === 'i18nKey' && ts.isStringLiteral(node.initializer)) {
          literals.add(node.initializer.text);
          local.add(node.initializer.text);
        } else if (USER_ATTRS.has(name)) {
          let init = node.initializer;
          if (ts.isJsxExpression(init)) init = init.expression;
          if (init) {
            if (ts.isConditionalExpression(init))
              [init.whenTrue, init.whenFalse].forEach((n) => checkValue(n, 'attribute'));
            else if (ts.isBinaryExpression(init)) checkValue(init.right, 'attribute');
            else checkValue(init, 'attribute');
          }
        }
      } else if (ts.isPropertyAssignment(node) && USER_PROPS.has(propName(node.name))) {
        const init = node.initializer;
        if (ts.isConditionalExpression(init)) [init.whenTrue, init.whenFalse].forEach((n) => checkValue(n, 'property'));
        else checkValue(init, 'property');
      } else if (ts.isParameter(node) && node.initializer && USER_PROPS.has(propName(node.name))) {
        checkValue(node.initializer, 'default');
      } else if (
        ts.isBindingElement(node) &&
        node.initializer &&
        USER_PROPS.has(propName(node.propertyName ?? node.name))
      ) {
        checkValue(node.initializer, 'default');
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (/^(useTranslation|withTranslation)$/.test(callee) || /TFunction/.test(callee)) {
          const a = node.arguments[0];
          if (a && ts.isStringLiteral(a)) namespaces.add(a.text);
          if (a && ts.isArrayLiteralExpression(a))
            a.elements.forEach((e) => ts.isStringLiteral(e) && namespaces.add(e.text));
        }
        if (USER_CALLS.test(callee.split('.').pop()) && node.arguments[0]) checkValue(node.arguments[0], 'call');
        // A hard-coded locale: toLocaleString('tr-TR'), localeCompare(x, 'tr').
        if (/(^|\.)(toLocale\w*|localeCompare)$/.test(callee) && !relFile.startsWith('src/i18n/'))
          for (const a of node.arguments)
            if (ts.isStringLiteral(a) && LOCALE_TAG.test(a.text))
              report(a, `${callee.split('.').pop()}('${a.text}')`, 'locale');
      } else if (
        ts.isNewExpression(node) &&
        /^Intl\./.test(node.expression.getText(sf)) &&
        !relFile.startsWith('src/i18n/')
      ) {
        const a = node.arguments?.[0];
        if (a && ts.isStringLiteral(a) && LOCALE_TAG.test(a.text))
          report(a, `${node.expression.getText(sf)}('${a.text}')`, 'locale');
      } else if (ts.isTypeReferenceNode(node) && node.typeName.getText(sf) === 'TFunction' && node.typeArguments?.[0]) {
        for (const m of node.typeArguments[0].getText(sf).matchAll(/'([\w-]+)'/g)) namespaces.add(m[1]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    fileNs.push({ file: relFile, namespaces, local });
    // Turkish in comments (translated files only).
    if (!pending && !skipFile) {
      lines.forEach((l, idx) => {
        const c = /(\/\/.*|\/\*.*|^\s*\*.*)$/.exec(l);
        if (c && TURKISH.test(c[0]) && !/i18n-ignore/.test(l))
          commentFindings.push(`${relFile}:${idx + 1}: ${c[0].trim().slice(0, 100)}`);
      });
    }
  }
  return { literals, prefixes, fileNs, findings, commentFindings, pendingFiles };
}

// ------------------------------------------------------------ main

const { locales, defaultLocale } = await loadLocaleConfig();
const codes = locales.map((l) => l.code);
const en = readLocaleDir(defaultLocale);
if (!en.size) err('syntax', `no ${defaultLocale} translation files in ${rel(LOCALES_DIR)}/${defaultLocale}`);

// Every message's syntax, English included.
const enInfo = new Map(); // ns -> key -> analysis
for (const [ns, keys] of en) {
  const m = new Map();
  for (const [k, v] of keys) {
    const a = analyze(v);
    a.problems.forEach((p) => err('syntax', `${defaultLocale}/${ns}.json "${k}": ${p}`));
    m.set(k, a);
  }
  enInfo.set(ns, m);
}

for (const dir of fs.readdirSync(LOCALES_DIR, { withFileTypes: true }))
  if (dir.isDirectory() && !codes.includes(dir.name))
    warn('config', `src/locales/${dir.name}/ is not in src/i18n/locales.ts: it is never loaded`);

const missingReport = [];
for (const loc of locales) {
  if (loc.code === defaultLocale || (ONLY_LOCALE && loc.code !== ONLY_LOCALE)) continue;
  const tr = readLocaleDir(loc.code);
  if (!fs.existsSync(path.join(LOCALES_DIR, loc.code))) err('config', `src/locales/${loc.code}/ is missing`);
  const cats = pluralCategories(loc.code);
  const missing = [];
  for (const ns of tr.keys())
    if (!en.has(ns)) err('unexpected', `${loc.code}/${ns}.json: no such namespace in ${defaultLocale}`);
  for (const [ns, enKeys] of en) {
    const keys = tr.get(ns) ?? new Map();
    // English plural groups: base -> forms.
    const plurals = new Map();
    for (const k of enKeys.keys()) {
      const m = PLURAL_SUFFIX.exec(k);
      if (m && enKeys.has(k.replace(PLURAL_SUFFIX, '_other'))) {
        const base = k.replace(PLURAL_SUFFIX, '');
        plurals.set(base, (plurals.get(base) ?? new Set()).add(m[1]));
      }
    }
    const expected = new Set();
    for (const k of enKeys.keys())
      if (!PLURAL_SUFFIX.test(k) || !plurals.has(k.replace(PLURAL_SUFFIX, ''))) expected.add(k);
    for (const base of plurals.keys()) for (const c of cats) expected.add(`${base}_${c}`);
    for (const k of expected) {
      const v = keys.get(k);
      if (v === undefined || v === '') missing.push(`${ns}:${k}`);
    }
    for (const [k, v] of keys) {
      const base = k.replace(PLURAL_SUFFIX, '');
      const isPluralForm = PLURAL_SUFFIX.test(k) && plurals.has(base);
      if (!expected.has(k)) {
        if (isPluralForm)
          warn(
            'plurals',
            `${loc.code}/${ns}.json "${k}": ${loc.code} has no "${k.match(PLURAL_SUFFIX)[1]}" plural form`,
          );
        else err('unexpected', `${loc.code}/${ns}.json "${k}": not in ${defaultLocale}/${ns}.json`);
        continue;
      }
      if (v === '') continue;
      const a = analyze(v);
      a.problems.forEach((p) => err('syntax', `${loc.code}/${ns}.json "${k}": ${p}`));
      const ref = enInfo.get(ns).get(isPluralForm ? `${base}_other` : k) ?? enInfo.get(ns).get(k);
      if (!ref) continue;
      for (const x of a.vars)
        if (!ref.vars.has(x))
          err(
            'placeholders',
            `${loc.code}/${ns}.json "${k}": {{${x}}} is not in ${defaultLocale} (${[...ref.vars].map((y) => `{{${y}}}`).join(', ') || 'none'})`,
          );
      for (const x of ref.vars)
        if (!a.vars.has(x) && !(isPluralForm && x === 'count'))
          (isPluralForm ? warn : err)(
            'placeholders',
            `${loc.code}/${ns}.json "${k}": {{${x}}} from ${defaultLocale} is missing`,
          );
      if (a.tags !== ref.tags)
        err(
          'placeholders',
          `${loc.code}/${ns}.json "${k}": tags ${a.tags || 'none'} differ from ${defaultLocale} (${ref.tags || 'none'})`,
        );
    }
  }
  if (missing.length) {
    const line = `${loc.code} (${loc.name}): ${missing.length} missing key(s)`;
    const list = missing.slice(0, LIST_LIMIT).map((k) => `    ${k}`);
    if (missing.length > LIST_LIMIT) list.push(`    … ${missing.length - LIST_LIMIT} more (--verbose)`);
    if (loc.complete) err('missing', [`${line}; ${loc.code} is marked complete`, ...list].join('\n'));
    else missingReport.push([`${line} (partial: English fills in)`, ...list].join('\n'));
  }
}
missingReport.forEach((m) => warn('missing', m));

// Sources: hard-coded strings and key usage.
const allow = loadAllowlist();
const scan = scanSources(allow);
const translated = scan.findings.filter((f) => !f.pending);
for (const f of translated) err('hardcoded', `${f.file}:${f.line} [${f.kind}] ${JSON.stringify(f.text.slice(0, 90))}`);
const pendingCounts = new Map();
for (const f of scan.findings.filter((x) => x.pending)) pendingCounts.set(f.file, (pendingCounts.get(f.file) ?? 0) + 1);
if (scan.commentFindings.length) {
  const list = scan.commentFindings.slice(0, LIST_LIMIT).map((c) => `    ${c}`);
  if (scan.commentFindings.length > LIST_LIMIT)
    list.push(`    … ${scan.commentFindings.length - LIST_LIMIT} more (--verbose)`);
  warn(
    'comments',
    [`${scan.commentFindings.length} comment line(s) with Turkish text (code comments are English):`, ...list].join(
      '\n',
    ),
  );
}

// Unused English keys (heuristic): a key counts as used when its literal
// ("ns:key", or "key" in a file using that namespace) or a template prefix
// (`ns:a.b.${x}`) appears in the sources. errors: keys are looked up by the
// server's codes at runtime and are not checked here.
const unused = [];
for (const [ns, keys] of en) {
  if (ns === 'errors') continue;
  // Files that use the namespace without a prefix (useTranslation('ns'), or
  // the default namespace, common).
  const files = scan.fileNs.filter((f) => f.namespaces.has(ns) || ns === 'common');
  const fileNames = new Set(files.map((f) => f.file));
  for (const k of keys.keys()) {
    const cands = [k, k.replace(PLURAL_SUFFIX, '')];
    const byLiteral = cands.some((c) => scan.literals.has(`${ns}:${c}`) || files.some((f) => f.local.has(c)));
    const byPrefix = scan.prefixes.some(({ prefix, file }) =>
      prefix.includes(':') ? `${ns}:${k}`.startsWith(prefix) : prefix && fileNames.has(file) && k.startsWith(prefix),
    );
    if (!byLiteral && !byPrefix) unused.push(`${ns}:${k}`);
  }
}
if (unused.length) {
  const list = unused.slice(0, LIST_LIMIT).map((k) => `    ${k}`);
  if (unused.length > LIST_LIMIT) list.push(`    … ${unused.length - LIST_LIMIT} more (--verbose)`);
  warn('unused', [`${unused.length} English key(s) look unused:`, ...list].join('\n'));
}

// Server error codes without a translation (once the server has its catalog).
// The panel normally merges the server's catalog into its errors namespace
// (src/i18n/resources.ts imports it; the server's own tests keep en/tr in
// sync); only a panel that doesn't is checked code by code.
const RESOURCES = path.join(ROOT, 'apps/panel/src/i18n/resources.ts');
const mergesServerCatalog =
  fs.existsSync(RESOURCES) && fs.readFileSync(RESOURCES, 'utf8').includes('server/src/locales/en/errors.json');
if (fs.existsSync(SERVER_ERRORS) && en.has('errors') && !mergesServerCatalog) {
  const codesInServer = new Set(Object.keys(JSON.parse(fs.readFileSync(SERVER_ERRORS, 'utf8'))));
  const missingCodes = [...codesInServer].filter((c) => !en.get('errors').has(c));
  if (missingCodes.length)
    warn(
      'errors',
      `${missingCodes.length} server error code(s) without errors:<CODE> (the server's English shows): ${missingCodes.slice(0, LIST_LIMIT).join(', ')}${missingCodes.length > LIST_LIMIT ? ', …' : ''}`,
    );
}

// ------------------------------------------------------------ report

const SECTIONS = {
  config: 'Configuration',
  syntax: 'Invalid JSON or message syntax',
  duplicates: 'Duplicate keys',
  missing: 'Missing translations',
  unexpected: 'Unexpected keys',
  plurals: 'Plural forms',
  placeholders: 'Interpolation and tags',
  hardcoded: 'Hard-coded user-facing strings (translated files)',
  comments: 'Comments',
  unused: 'Unused keys',
  errors: 'Server error codes',
};
const print = (items, label) => {
  const by = new Map();
  for (const x of items) by.set(x.section, [...(by.get(x.section) ?? []), x.msg]);
  for (const [section, msgs] of by) {
    console.log(`\n${label} · ${SECTIONS[section] ?? section} (${msgs.length})`);
    const shown = section === 'hardcoded' && !VERBOSE ? msgs.slice(0, 60) : msgs;
    shown.forEach((m) => console.log(`  ${m}`));
    if (shown.length < msgs.length) console.log(`  … ${msgs.length - shown.length} more (--verbose)`);
  }
};

const keyCount = [...en.values()].reduce((n, m) => n + m.size, 0);
console.log(`i18n check: ${codes.join(', ')} · ${en.size} namespaces · ${keyCount} English keys`);
if (pendingCounts.size) {
  const total = [...pendingCounts.values()].reduce((a, b) => a + b, 0);
  console.log(`\npending · not translated yet (${pendingCounts.size} files marked "i18n-pending", ${total} strings)`);
  const rows = [...pendingCounts].sort((a, b) => b[1] - a[1]);
  for (const [file, n] of rows) console.log(`  ${String(n).padStart(4)}  ${file}  (${scan.pendingFiles.get(file)})`);
  if (SHOW_PENDING)
    for (const f of scan.findings.filter((x) => x.pending && x.file.includes(PENDING_FILTER)))
      console.log(`    ${f.file}:${f.line} [${f.kind}] ${JSON.stringify(f.text.slice(0, 90))}`);
  else console.log('  (list them: pnpm i18n:check --pending <file>)');
}
print(warnings, 'warning');
print(errors, 'ERROR');
console.log(
  `\n${errors.length ? `✗ ${errors.length} error(s)` : '✓ no errors'}, ${warnings.length} warning(s)` +
    (pendingCounts.size ? `, ${pendingCounts.size} file(s) pending translation` : ''),
);
process.exit(errors.length ? 1 : 0);
