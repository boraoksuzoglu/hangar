// Which syntax colour (--syn-* in index.css) each lezer highlighting tag
// takes. Shared by the code editor (CodeEditor.tsx, a HighlightStyle) and the
// read-only code blocks (highlight.ts, .syn-* classes), so both read alike.
import { tags as t, type Tag } from '@lezer/highlight';

export type SyntaxName =
  | 'keyword'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'type'
  | 'property'
  | 'punct'
  | 'regexp'
  | 'tag'
  | 'attr'
  | 'invalid';

export const SYNTAX: { tag: Tag | Tag[]; name: SyntaxName }[] = [
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier, t.self],
    name: 'keyword',
  },
  { tag: [t.string, t.special(t.string), t.docString], name: 'string' },
  { tag: [t.number, t.bool, t.null, t.atom], name: 'number' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], name: 'comment' },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName))],
    name: 'function',
  },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.variableName), t.special(t.variableName)], name: 'type' },
  { tag: [t.propertyName, t.definition(t.propertyName), t.heading], name: 'property' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.angleBracket, t.derefOperator], name: 'punct' },
  { tag: [t.regexp, t.escape], name: 'regexp' },
  { tag: [t.tagName, t.meta], name: 'tag' },
  { tag: [t.attributeName], name: 'attr' },
  { tag: t.invalid, name: 'invalid' },
];
