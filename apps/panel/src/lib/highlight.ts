// Syntax highlighting for read-only code blocks (CodeBlock.tsx). Loaded on
// demand, and each language's parser is loaded on its own when first needed,
// so a page with one shell command does not carry the SQL or YAML grammars.
// The output is plain text runs with .syn-* classes (colours in index.css).
import { highlightCode, tagHighlighter, tags as t } from '@lezer/highlight';
import { StreamLanguage, type Language, type StreamParser } from '@codemirror/language';
import { SYNTAX } from './syntax.ts';

export type CodeLang =
  'ts' | 'tsx' | 'js' | 'jsx' | 'json' | 'bash' | 'sql' | 'toml' | 'yaml' | 'env' | 'dockerfile' | 'nginx' | 'text';
/** A run of text and its class ('' for plain text). Line breaks are '\n' runs. */
export type Segment = [text: string, cls: string];

type Parser = Language['parser'];

const classes = tagHighlighter(SYNTAX.map(({ tag, name }) => ({ tag, class: `syn-${name}` })));
// In config files the keys are what you scan for: they take the type colour
// (blue) instead of the near-text property colour.
const configClasses = tagHighlighter(
  SYNTAX.map(({ tag, name }) => ({ tag, class: `syn-${name === 'property' ? 'type' : name}` })),
);
const CONFIG = new Set<CodeLang>(['json', 'toml', 'yaml', 'env']);

const stream = (p: StreamParser<unknown>) => StreamLanguage.define(p).parser;

// Shell, with the command word of each line (and after |, &&, ;) marked as a
// function, so `claude mcp add …` or `curl …` reads like it does in a terminal
// theme. The rest (flags, strings, $VARS, comments) is the legacy shell mode.
type ShellState = { inner: unknown; cmd: boolean; cont: boolean };
const commandShell = async (): Promise<StreamParser<ShellState>> => {
  const { shell } = await import('@codemirror/legacy-modes/mode/shell');
  const inner = shell as StreamParser<unknown>;
  return {
    name: 'shell',
    startState: (unit) => ({ inner: inner.startState!(unit), cmd: true, cont: false }),
    copyState: (s) => ({ inner: inner.copyState ? inner.copyState(s.inner) : s.inner, cmd: s.cmd, cont: s.cont }),
    token(stream, s) {
      if (stream.sol()) {
        if (!s.cont) s.cmd = true;
        s.cont = false;
      }
      if (stream.eatSpace()) return null;
      // NAME=value before a command (FOO=1 npm run build): the command follows.
      if (s.cmd && stream.match(/^[A-Za-z_]\w*=("[^"]*"|'[^']*'|[^\s;|&]*)/)) return 'def';
      const style = inner.token(stream, s.inner);
      const word = stream.current();
      if (word === '\\' && stream.eol()) {
        s.cont = true;
        return style;
      }
      if (/^([|&;(]+|\$\()$/.test(word)) s.cmd = true;
      else if (s.cmd && (style === null || style === 'builtin') && /^[\w./~+-]+$/.test(word)) {
        // sudo / env / time run the next word as the command.
        s.cmd = /^(sudo|env|time|exec|nohup)$/.test(word);
        return 'command';
      } else if (style !== 'comment' && !/=/.test(word)) s.cmd = false;
      return style;
    },
    tokenTable: { command: t.function(t.variableName) },
  };
};

// KEY=value lines (.env files), # comments.
const env: StreamParser<{ value: boolean }> = {
  name: 'env',
  startState: () => ({ value: false }),
  token(stream, s) {
    if (stream.sol()) s.value = false;
    if (!s.value) {
      if (stream.eatSpace()) return null;
      if (stream.peek() === '#') {
        stream.skipToEnd();
        return 'comment';
      }
      if (stream.match(/^export\s+/)) return 'keyword';
      if (stream.match(/^[A-Za-z_][\w.-]*/)) return 'propertyName';
      if (stream.eat('=')) {
        s.value = true;
        return 'operator';
      }
      stream.next();
      return null;
    }
    stream.skipToEnd();
    return 'string';
  },
  tokenTable: { propertyName: t.propertyName },
};

const parsers: Record<Exclude<CodeLang, 'text'>, () => Promise<Parser>> = {
  ts: async () => (await import('@codemirror/lang-javascript')).typescriptLanguage.parser,
  tsx: async () => (await import('@codemirror/lang-javascript')).tsxLanguage.parser,
  js: async () => (await import('@codemirror/lang-javascript')).javascriptLanguage.parser,
  jsx: async () => (await import('@codemirror/lang-javascript')).jsxLanguage.parser,
  json: async () => (await import('@codemirror/lang-json')).jsonLanguage.parser,
  sql: async () => (await import('@codemirror/lang-sql')).PostgreSQL.language.parser,
  bash: async () => stream((await commandShell()) as StreamParser<unknown>),
  toml: async () => stream((await import('@codemirror/legacy-modes/mode/toml')).toml as StreamParser<unknown>),
  yaml: async () => stream((await import('@codemirror/legacy-modes/mode/yaml')).yaml as StreamParser<unknown>),
  dockerfile: async () =>
    stream((await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile as StreamParser<unknown>),
  nginx: async () => stream((await import('@codemirror/legacy-modes/mode/nginx')).nginx as StreamParser<unknown>),
  env: async () => stream(env as StreamParser<unknown>),
};

const loaded = new Map<CodeLang, Promise<Parser>>();

export async function highlight(code: string, lang: CodeLang): Promise<Segment[]> {
  if (lang === 'text') return [[code, '']];
  let p = loaded.get(lang);
  if (!p) loaded.set(lang, (p = parsers[lang]()));
  const parser = await p;
  const out: Segment[] = [];
  highlightCode(
    code,
    parser.parse(code),
    CONFIG.has(lang) ? configClasses : classes,
    (text, cls) => {
      const last = out[out.length - 1];
      // Neighbouring runs of the same class become one.
      if (last && last[1] === cls) last[0] += text;
      else out.push([text, cls]);
    },
    () => out.push(['\n', '']),
  );
  return out;
}
