// Environment variables.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, errorText } from '../../lib/api.ts';
import { LoadGate, SaveBar } from '../../components/ui/index.ts';
import { type AppItem } from './Apps.tsx';
import { LinkedEnv, type EnvSource } from './AppLinks.tsx';
import { ENV_RULES, KeyValueEditor, kvReset, kvRows, kvState, type KvRow } from '../../components/KeyValueEditor.tsx';
import { Section } from './AppSection.tsx';

export function EnvEditor({ a }: { a: AppItem }) {
  const { t } = useTranslation('apps');
  const [rows, setRows] = useState<KvRow[] | null>(null);
  const [sources, setSources] = useState<EnvSource[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    api<{ values: Record<string, string>; sources: EnvSource[] }>(`/apps/${a.slug}/env`)
      .then((r) => {
        setRows(kvRows(r.values));
        setSources(r.sources ?? []);
        setLoadErr(null);
      })
      .catch((e) => setLoadErr(errorText(e)));
  }, [a.slug, attempt]);
  if (!rows) return <LoadGate error={loadErr} onRetry={() => setAttempt((n) => n + 1)} variant="rows" count={3} card />;
  const st = kvState(rows, ENV_RULES);
  const save = async (redeploy: boolean) => {
    if (!st.valid) return;
    setBusy(true);
    setErr(null);
    try {
      await api(`/apps/${a.slug}/env`, { method: 'PUT', body: { values: st.values, redeploy } });
      setRows(kvRows(st.values));
      setSaved(redeploy ? t('env.savedDeploy') : t('env.saved'));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={t('env.title')} desc={t('env.desc')}>
      <LinkedEnv slug={a.slug} sources={sources} />
      <KeyValueEditor
        rows={rows}
        onChange={(r) => {
          setSaved(null);
          setErr(null);
          setRows(r);
        }}
        rules={ENV_RULES}
        disabled={busy}
        emptyHint={t('env.emptyHint')}
      />
      <SaveBar
        dirty={st.dirty}
        busy={busy}
        error={err ?? (st.valid ? null : t('env.invalid'))}
        saved={saved}
        changed={st.changed}
        onSave={() => save(true)}
        saveLabel={t('env.saveDeploy')}
        saveDisabled={!st.valid}
        alt={{ label: t('env.saveOnly'), onClick: () => save(false) }}
        onReset={() => {
          setErr(null);
          setRows(kvReset(rows));
        }}
      />
    </Section>
  );
}
