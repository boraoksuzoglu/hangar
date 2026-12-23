// The one editor for names and values the panel keeps: an app's environment
// variables, Edge Function secrets, and any other KEY=value list. Rows are a
// draft: the page holds them (useState), shows the save bar while
// kvState(rows).dirty, and sends kvState's values (a full map) or set/unset
// (a change list) to its own API.
//
// Two kinds of list (KvRules):
// - ENV_RULES: saved values are read back; they are masked until the eye shows them.
// - SECRET_RULES (writeOnly): saved entries come back as names only; a value
//   typed into a saved row replaces it and is never shown again after saving.
import i18n from 'i18next';
import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, EmptyState, SecretInput } from './ui/index.ts';

export type KvRow = {
  id: number;
  key: string;
  value: string;
  /** The saved entry the row started from; null for a row added here. `value: null`: write-only (not known). */
  orig: { key: string; value: string | null } | null;
  /** A saved entry marked for removal (undone with the same button). */
  removed?: boolean;
};

export type KvRules = {
  /** A valid name. */
  pattern: RegExp;
  /** Said when a name does not match (translated when called). */
  patternHint: () => string;
  /** Names typed are upper-cased and stripped to [A-Z0-9_]. */
  upper?: boolean;
  /** A reason a valid name still cannot be used (translated), or null. */
  reserved?: (key: string) => string | null;
  /** Values are never read back (secrets): a new entry needs a value. */
  writeOnly?: boolean;
};

/** App environment variables (core apps/env.ts writeEnv). */
export const ENV_RULES: KvRules = {
  pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
  patternHint: () => i18n.t('components:kv.rules.envName'),
};
/** Edge Function secrets (agent functions.ts SECRET_RE). */
export const SECRET_RULES: KvRules = {
  pattern: /^[A-Z_][A-Z0-9_]{0,99}$/,
  patternHint: () => i18n.t('components:kv.rules.secretName'),
  upper: true,
  writeOnly: true,
  reserved: (k) => (k.startsWith('SUPABASE_') ? i18n.t('components:kv.rules.supabaseReserved') : null),
};

let seq = 0;
/** Rows from saved values (env mode). */
export const kvRows = (values: Record<string, string>): KvRow[] =>
  Object.entries(values).map(([key, value]) => ({ id: ++seq, key, value, orig: { key, value } }));
/** Rows from saved names whose values are never read back (secret mode). */
export const kvSecretRows = (names: string[]): KvRow[] =>
  names.map((key) => ({ id: ++seq, key, value: '', orig: { key, value: null } }));
/** The rows as saved (the save bar's Cancel). */
export const kvReset = (rows: KvRow[]): KvRow[] =>
  rows.filter((r) => r.orig).map((r) => ({ id: r.id, key: r.orig!.key, value: r.orig!.value ?? '', orig: r.orig }));
const blankRow = (): KvRow => ({ id: ++seq, key: '', value: '', orig: null });

const isBlank = (r: KvRow) => !r.orig && !r.key.trim() && !r.value;
const isWriteOnly = (r: KvRow) => r.orig?.value === null;

export type KvState = {
  /** Something would be saved. */
  dirty: boolean;
  /** Problems by row id; nothing is saved while there are any. */
  errors: Record<number, string>;
  valid: boolean;
  /** Every entry after saving, for an API that takes the whole map (env). */
  values: Record<string, string>;
  /** What to write and what to delete, for an API that takes changes (secrets). */
  set: Record<string, string>;
  unset: string[];
  /** For the save bar: "A (new) · B · C (to delete)". */
  changed: string[];
  /** Rows that differ from what is saved (by id), for the row marker. */
  edited: Set<number>;
};

// Computed during render, so the texts are in the current language.
export function kvState(rows: KvRow[], rules: KvRules): KvState {
  const errors: Record<number, string> = {};
  const set: Record<string, string> = {};
  const unset: string[] = [];
  const values: Record<string, string> = {};
  const changed: string[] = [];
  const edited = new Set<number>();
  const live = rows.filter((r) => !r.removed && !isBlank(r));
  const seen = new Map<string, number>();
  for (const r of live) {
    const key = r.key.trim();
    if (!key) errors[r.id] = i18n.t('components:kv.errors.nameRequired');
    else if (!rules.pattern.test(key)) errors[r.id] = rules.patternHint();
    else if (rules.reserved?.(key) && key !== r.orig?.key) errors[r.id] = rules.reserved(key)!;
    else if (seen.has(key))
      errors[r.id] = isWriteOnly(rows.find((x) => x.id === seen.get(key))!)
        ? i18n.t('components:kv.errors.savedName')
        : i18n.t('components:kv.errors.duplicate');
    else if (!r.orig && rules.writeOnly && !r.value) errors[r.id] = i18n.t('components:kv.errors.valueRequired');
    if (key) seen.set(key, r.id);
  }
  for (const r of rows) {
    if (isBlank(r)) continue;
    const key = r.key.trim();
    if (r.removed) {
      if (r.orig) {
        unset.push(r.orig.key);
        changed.push(i18n.t('components:kv.changed.removed', { name: r.orig.key }));
        edited.add(r.id);
      }
      continue;
    }
    if (!isWriteOnly(r)) values[key] = r.value;
    if (!r.orig) {
      set[key] = r.value;
      changed.push(i18n.t('components:kv.changed.added', { name: key || i18n.t('components:kv.changed.unnamed') }));
      edited.add(r.id);
    } else if (isWriteOnly(r)) {
      if (r.value) {
        set[key] = r.value;
        changed.push(key);
        edited.add(r.id);
      }
    } else if (key !== r.orig.key || r.value !== r.orig.value) {
      if (key !== r.orig.key) unset.push(r.orig.key);
      set[key] = r.value;
      changed.push(key === r.orig.key ? key : `${r.orig.key} → ${key}`);
      edited.add(r.id);
    }
  }
  return {
    dirty: changed.length > 0,
    errors,
    valid: Object.keys(errors).length === 0,
    values,
    set,
    unset,
    changed,
    edited,
  };
}

/** KEY=value lines of a .env file: comments, blank lines and `export` are skipped, quotes removed. */
export function parseDotenv(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const key = line
      .slice(0, i)
      .replace(/^export\s+/, '')
      .trim();
    let value = line.slice(i + 1).trim();
    const q = value.match(/^(['"`])(.*)\1$/);
    if (q) value = q[1] === '"' ? q[2].replace(/\\n/g, '\n').replace(/\\"/g, '"') : q[2];
    else value = value.replace(/\s+#.*$/, '');
    if (key) out.push([key, value.replace(/[\r\n]+/g, ' ')]);
  }
  return out;
}

const ICON = {
  remove: 'M5 7h14M10 7V5h4v2m-6 0 .7 11.2a1 1 0 0 0 1 .8h4.6a1 1 0 0 0 1-.8L16 7',
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
};
function RowIcon({ d }: { d: string }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={d} />
    </svg>
  );
}

/** What one entry is called, which picks the editor's wording: "variable" or "secret". */
export type KvNoun = 'variable' | 'secret';

export function KeyValueEditor({
  rows,
  onChange,
  rules = ENV_RULES,
  disabled = false,
  noun,
  namePlaceholder,
  emptyTitle,
  emptyHint,
}: {
  rows: KvRow[];
  onChange: (rows: KvRow[]) => void;
  rules?: KvRules;
  disabled?: boolean;
  /** "variable" or "secret"; by default "secret" for a write-only list, else "variable". Other values: the default. */
  noun?: KvNoun | (string & {});
  namePlaceholder?: string;
  emptyTitle?: string;
  emptyHint?: string;
}) {
  const { t } = useTranslation(['components', 'common']);
  const kind: KvNoun =
    noun === 'secret' ? 'secret' : noun === 'variable' ? 'variable' : rules.writeOnly ? 'secret' : 'variable';
  const st = kvState(rows, rules);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const focusId = useRef<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusId.current === null) return;
    box.current?.querySelector<HTMLInputElement>(`[data-kv-name="${focusId.current}"]`)?.focus();
    focusId.current = null;
  });
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(timer);
  }, [note]);

  const cleanKey = (k: string) => (rules.upper ? k.toUpperCase().replace(/[^A-Z0-9_]/g, '') : k.replace(/\s+/g, ''));
  const patch = (id: number, p: Partial<KvRow>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const add = () => {
    const r = blankRow();
    focusId.current = r.id;
    onChange([...rows, r]);
  };
  const remove = (r: KvRow) =>
    r.orig
      ? patch(r.id, { removed: !r.removed, ...(r.removed ? {} : { value: isWriteOnly(r) ? '' : r.value }) })
      : onChange(rows.filter((x) => x.id !== r.id));
  // Pasted KEY=value lines: a name already in the list gets the new value, the rest are added.
  const merge = (text: string) => {
    const pairs = parseDotenv(text);
    if (!pairs.length) return false;
    let next = rows.filter((r) => !isBlank(r));
    let added = 0;
    let updated = 0;
    for (const [k, v] of pairs) {
      const key = cleanKey(k);
      const hit = next.find((r) => (r.removed ? r.orig?.key : r.key.trim()) === key);
      if (hit) {
        next = next.map((r) => (r === hit ? { ...r, key, value: v, removed: false } : r));
        updated++;
      } else {
        next = [...next, { id: ++seq, key, value: v, orig: null }];
        added++;
      }
    }
    onChange(next);
    setNote(
      [added && t(`kv.${kind}.added`, { count: added }), updated && t(`kv.${kind}.updated`, { count: updated })]
        .filter(Boolean)
        .join(' '),
    );
    return true;
  };
  // A whole .env pasted into a name field is split into rows.
  const onNamePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    if (!/[\n]/.test(text.trim()) && !/^[^=]+=/.test(text.trim())) return;
    if (parseDotenv(text).length < 1) return;
    e.preventDefault();
    merge(text); // drops the blank row it was pasted into
  };

  const count = rows.filter((r) => !r.removed && !isBlank(r)).length;

  return (
    <div ref={box} className="space-y-3">
      {rows.length === 0 ? (
        <div className="rounded-inner border border-dashed border-[var(--line-strong)]">
          <EmptyState
            size="compact"
            icon="key"
            title={emptyTitle ?? t(`kv.${kind}.empty`)}
            description={emptyHint}
            action={disabled ? undefined : { label: t(`kv.${kind}.addFirst`), onClick: add }}
            secondary={disabled ? undefined : { label: t('kv.paste'), onClick: () => setPasteOpen(true) }}
          />
        </div>
      ) : (
        <div className="overflow-hidden rounded-inner border border-[var(--line)]">
          <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] gap-2 border-b border-[var(--line)] bg-surface-0 px-3 py-2 sm:grid">
            <span className="eyebrow">{t('common:fields.name')}</span>
            <span className="eyebrow">{t('fields.value')}</span>
          </div>
          <ul className="divide-y divide-[var(--line)]">
            {rows.map((r) => {
              const err = st.errors[r.id];
              const writeOnly = isWriteOnly(r);
              const edited = st.edited.has(r.id);
              return (
                <li
                  key={r.id}
                  className={`relative grid grid-cols-[minmax(0,1fr)_2rem] items-center gap-x-2 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] ${r.removed ? 'bg-surface-0' : ''}`}
                >
                  {edited && (
                    <span
                      aria-hidden
                      title={r.removed ? t('kv.deletedOnSave') : t('kv.unsaved')}
                      className={`absolute top-1/2 left-1 h-1.5 w-1.5 -translate-y-1/2 rounded-full ${r.removed ? 'bg-[var(--bad)]' : 'bg-[var(--warn)]'}`}
                    />
                  )}
                  {/* Name: a saved secret's name is fixed (its value cannot be read back to move it). */}
                  {writeOnly ? (
                    <div
                      className={`order-1 flex min-w-0 items-center gap-2 px-1 font-mono text-xs ${r.removed ? 'text-muted line-through' : ''}`}
                    >
                      <span className="truncate" title={r.key}>
                        {r.key}
                      </span>
                    </div>
                  ) : (
                    <input
                      data-kv-name={r.id}
                      value={r.key}
                      onChange={(e) => patch(r.id, { key: cleanKey(e.target.value) })}
                      onPaste={onNamePaste}
                      placeholder={namePlaceholder ?? t('kv.namePlaceholder')}
                      aria-label={t('common:fields.name')}
                      aria-invalid={!!err}
                      disabled={disabled || r.removed}
                      autoComplete="off"
                      spellCheck={false}
                      className={`order-1 font-mono !text-xs ${r.removed ? 'line-through opacity-60' : ''} ${err ? '!border-[var(--bad)]/60' : ''}`}
                    />
                  )}
                  {/* DOM (and Tab) order: name, value, remove. On a phone the remove
                      button sits beside the name and the value takes the next line. */}
                  <div className="order-3 col-span-2 min-w-0 sm:order-2 sm:col-span-1">
                    {r.removed ? (
                      <div className="px-1 text-xs text-muted">{t('kv.deletedOnSaveNote')}</div>
                    ) : (
                      <SecretInput
                        value={r.value}
                        onChange={(v) => patch(r.id, { value: v })}
                        placeholder={writeOnly ? t('kv.savedPlaceholder') : t('kv.valuePlaceholder')}
                        aria-label={r.key ? t('kv.valueOf', { name: r.key }) : t('kv.valueOfNew')}
                        disabled={disabled}
                        inputClassName="font-mono !text-xs"
                      />
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => remove(r)}
                    disabled={disabled}
                    aria-label={
                      r.removed
                        ? t('kv.keepRow', { name: r.key })
                        : r.key
                          ? t('kv.deleteRow', { name: r.key })
                          : t('kv.deleteBlankRow')
                    }
                    title={r.removed ? t('kv.undo') : t('common:actions.delete')}
                    className={`order-2 grid h-8 w-8 place-items-center justify-self-end rounded-control-sm transition outline-none focus-visible:ring-4 focus-visible:ring-[var(--focus-ring)] disabled:opacity-40 sm:order-3 ${
                      r.removed
                        ? 'text-[var(--text)] hover:bg-surface-3'
                        : 'text-muted hover:bg-[var(--bad)]/10 hover:text-[var(--bad-strong)]'
                    }`}
                  >
                    <RowIcon d={r.removed ? ICON.undo : ICON.remove} />
                  </button>
                  {err && (
                    <div role="alert" className="order-4 col-span-2 px-1 text-xs text-[var(--bad-text)] sm:col-span-3">
                      {err}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {pasteOpen && (
        <div className="space-y-2.5 rounded-inner border border-[var(--line)] bg-surface-0 p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-[13px] font-medium">{t('kv.pasteTitle')}</span>
            <span className="text-xs text-muted">{t(`kv.${kind}.pasteHint`)}</span>
          </div>
          <textarea
            rows={5}
            autoFocus
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={t('kv.pastePlaceholder')}
            spellCheck={false}
            autoComplete="off"
            data-1p-ignore=""
            data-lpignore="true"
            className="font-mono !text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setPasteOpen(false);
                setPasteText('');
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="button"
              disabled={!parseDotenv(pasteText).length}
              onClick={() => {
                if (merge(pasteText)) {
                  setPasteOpen(false);
                  setPasteText('');
                }
              }}
            >
              {parseDotenv(pasteText).length
                ? t('kv.addRows', { count: parseDotenv(pasteText).length })
                : t('common:actions.add')}
            </Button>
          </div>
        </div>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" onClick={add} disabled={disabled}>
            {t(`kv.${kind}.add`)}
          </Button>
          {!pasteOpen && (
            <Button type="button" variant="ghost" onClick={() => setPasteOpen(true)} disabled={disabled}>
              {t('kv.paste')}
            </Button>
          )}
          <span className="ml-auto text-xs text-muted tabular-nums">{note ?? t(`kv.${kind}.count`, { count })}</span>
        </div>
      )}
      {rules.writeOnly && <p className="text-xs text-muted">{t('kv.writeOnlyNote')}</p>}
    </div>
  );
}
