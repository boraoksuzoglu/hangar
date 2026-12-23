// The code editor of Edge Functions and e-mail templates: CodeMirror 6 with TypeScript / JSX /
// JSON highlighting, bracket matching, search and auto-indent. Loaded on
// demand (lazy) so the rest of the panel does not carry it. Its colours come
// from the theme variables (--syn-*), so it follows the light/dark theme.
import { useEffect, useRef } from 'react';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { EditorState, type Extension } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { SYNTAX } from '../lib/syntax.ts';

// Colours from the shared map (syntax.ts), so code blocks read the same.
const highlight = HighlightStyle.define(
  SYNTAX.map(({ tag, name }) =>
    name === 'invalid'
      ? { tag, color: 'var(--bad)' }
      : name === 'comment'
        ? { tag, color: 'var(--syn-comment)', fontStyle: 'italic' }
        : { tag, color: `var(--syn-${name})` },
  ),
);

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', color: 'var(--text)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
  '.cm-content': { padding: '12px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-activeLine': { backgroundColor: 'var(--surface-1)' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'color-mix(in srgb, var(--text) 32%, transparent)',
    borderRight: '1px solid var(--line)',
  },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 12px', minWidth: '2.5em' },
  '.cm-foldGutter .cm-gutterElement': { padding: '0 4px', color: 'var(--muted)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--surface-3)',
    outline: '1px solid var(--line-strong)',
    borderRadius: '2px',
  },
  '.cm-selectionMatch': { backgroundColor: 'var(--surface-3)' },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 25%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--warn) 50%, transparent)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--warn) 45%, transparent)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--surface-3)', border: 'none', color: 'var(--muted)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--panel-solid)',
    border: '1px solid var(--line)',
    borderRadius: '12px',
    boxShadow: 'var(--shadow-pop)',
    overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete > ul > li': { padding: '3px 10px !important' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--surface-3)', color: 'var(--text)' },
  '.cm-panels': { backgroundColor: 'var(--panel-solid)', color: 'var(--text)', borderColor: 'var(--line)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-search': { padding: '8px 10px', fontFamily: 'inherit' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': { fontSize: '12px' },
  '.cm-textfield': {
    backgroundColor: 'var(--input-bg)',
    border: '1px solid var(--line)',
    borderRadius: '9999px',
    padding: '3px 10px',
    color: 'var(--text)',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--surface-2)',
    border: '1px solid var(--line)',
    borderRadius: '9999px',
    padding: '3px 10px',
    color: 'var(--text)',
  },
});

const language = (file: string): Extension => {
  if (/\.json$/i.test(file)) return json();
  if (/\.html$/i.test(file)) return []; // e-mail templates: plain text
  return javascript({ typescript: !/\.jsx?$|\.mjs$/i.test(file), jsx: /\.[jt]sx$/i.test(file) });
};

export default function CodeEditor({
  file,
  value,
  onChange,
  label,
}: {
  file: string;
  value: string;
  onChange: (v: string) => void;
  label?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const change = useRef(onChange);
  change.current = onChange;

  // One editor per file (its own undo history and language).
  useEffect(() => {
    const el = host.current!;
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        indentUnit.of('  '),
        EditorState.tabSize.of(2),
        syntaxHighlighting(highlight),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        language(file),
        theme,
        EditorView.contentAttributes.of({
          'aria-label': label ?? file,
          spellcheck: 'false',
          autocapitalize: 'off',
          autocorrect: 'off',
        }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) change.current(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: el });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
  }, [file]); // eslint-disable-line react-hooks/exhaustive-deps

  // A change from outside (not typed here) replaces the text.
  useEffect(() => {
    const ed = view.current;
    if (ed && ed.state.doc.toString() !== value)
      ed.dispatch({ changes: { from: 0, to: ed.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={host} className="h-full min-w-0 flex-1 overflow-hidden" />;
}
