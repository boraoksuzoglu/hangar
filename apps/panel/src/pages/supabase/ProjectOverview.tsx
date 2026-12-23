// Address, keys and how to connect.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeBlock } from '../../components/CodeBlock.tsx';
import { useSearchParams } from 'react-router';
import { api, errorText, fmtMem } from '../../lib/api.ts';
import { AddressesSection } from '../domains/AddressesSection.tsx';
import { Button, CopyField, EmptyState, ErrorBox, Field, Loading, SettingsStack } from '../../components/ui/index.ts';
import { type Detail, Section } from './shared.tsx';

export function Overview({ d, reload }: { d: Detail; reload: () => void }) {
  const { t } = useTranslation(['projects', 'common']);
  const p = d.project;
  const [params, setParams] = useSearchParams();
  const [keys, setKeys] = useState<{ url: string; publishable: string; anon: string } | null>(null);
  const [secret, setSecret] = useState<{ secret: string; serviceRole: string } | null>(null);
  const [studioBusy, setStudioBusy] = useState(false);
  const [studioErr, setStudioErr] = useState<string | null>(null);
  const running = p.status === 'running';

  useEffect(() => {
    if (running)
      api(`/projects/${p.slug}/keys`)
        .then(setKeys)
        .catch(() => {});
  }, [p.slug, running]);

  const openStudio = async () => {
    setStudioBusy(true);
    setStudioErr(null);
    // Open the tab right away (popup blockers), then point it at the ticket link.
    const win = window.open('about:blank', '_blank');
    try {
      const r = await api<{ url: string }>(`/projects/${p.slug}/studio`, { method: 'POST' });
      if (win) win.location.href = r.url;
      else location.href = r.url;
      reload();
    } catch (e) {
      win?.close();
      setStudioErr(errorText(e));
    } finally {
      setStudioBusy(false);
    }
  };

  // Coming back from an expired Studio session (?studio=1): offer to reopen.
  useEffect(() => {
    if (params.get('studio') === '1') {
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  return (
    <SettingsStack>
      <AddressesSection kind="project" slug={p.slug} localAddress={p.localAddress} serverName={p.serverName} />
      <Section title={t('studio.title')} desc={t('studio.desc')}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-muted">
            {t('studio.status', {
              state:
                p.studio === 'running'
                  ? t('studio.state.running')
                  : p.studio === 'starting'
                    ? t('studio.state.starting')
                    : t('studio.state.stopped'),
            })}
            {!p.domain && <> · {t('studio.needsDomain')}</>}
          </div>
          <Button
            variant="primary"
            className="shrink-0 whitespace-nowrap"
            onClick={openStudio}
            loading={studioBusy}
            disabled={!running || !p.domain}
          >
            {t('studio.open')}
          </Button>
        </div>
        <ErrorBox error={studioErr} />
      </Section>

      <Section title={t('connection.title')} desc={t('connection.desc')}>
        {keys ? (
          <>
            <Field label={t('connection.url')}>
              <CopyField value={keys.url} />
            </Field>
            <Field label={t('connection.publishable')} hint={t('connection.publishableHint')}>
              <CopyField value={keys.publishable} />
            </Field>
            <Field label={t('connection.anon')} hint={t('connection.anonHint')}>
              <CopyField value={keys.anon} />
            </Field>
            <Field label={t('connection.secret')} hint={t('connection.secretHint')}>
              <CopyField
                secret
                value={secret?.secret ?? null}
                onReveal={async () => setSecret(await api(`/projects/${p.slug}/keys/reveal`, { method: 'POST' }))}
              />
            </Field>
            <Field label={t('connection.serviceRole')} hint={t('connection.serviceRoleHint')}>
              <CopyField
                secret
                value={secret?.serviceRole ?? null}
                onReveal={async () => setSecret(await api(`/projects/${p.slug}/keys/reveal`, { method: 'POST' }))}
              />
            </Field>
            <CodeBlock
              lang="ts"
              title="supabase.ts"
              code={`import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  '${keys.url}',
  '${keys.publishable}'
)`}
            />
          </>
        ) : running ? (
          <Loading variant="section" />
        ) : (
          <EmptyState size="compact" icon="key" title={t('connection.notRunning')} />
        )}
      </Section>

      <Section title={t('resources.title')} desc={t('resources.desc', { size: fmtMem(p.memBytes) })}>
        {d.services.length === 0 && <EmptyState size="compact" icon="layers" title={t('resources.empty')} />}
        <table className="w-full text-sm">
          <tbody>
            {d.services.map((s) => (
              <tr key={s.service} className="border-b border-line last:border-0">
                <td className="py-1.5">{s.service}</td>
                <td className="py-1.5 text-xs text-muted">
                  {s.state === 'running' ? s.health || t('resources.running') : s.state}
                </td>
                <td className="py-1.5 text-right tabular-nums">{fmtMem(s.memBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </SettingsStack>
  );
}
