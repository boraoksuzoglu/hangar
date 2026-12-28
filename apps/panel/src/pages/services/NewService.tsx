// Choosing a template and creating a service.

import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api, errorText } from '../../lib/api.ts';
import { useAppState } from '../../lib/app-state.ts';
import { DomainCheck, fullDomain } from '../../components/DomainCheck.tsx';
import { BrandLogo } from '../../components/brands.tsx';
import { SizePicker, useServiceTexts } from './ServiceSize.tsx';
import {
  Button,
  ErrorBox,
  Field,
  LoadGate,
  Modal,
  Notice,
  ServerPicker,
  usePoll,
  isReadyApp,
  servicePath,
} from '../../components/ui/index.ts';
import { type Template } from './shared.tsx';

export function useServiceTemplates() {
  return usePoll(() => api<{ templates: Template[] }>('/service-templates'), 0);
}

/** A template to pick: brand logo, name, one line. */
export function TemplateCard<T extends Pick<Template, 'id' | 'name' | 'description'>>({
  t,
  onPick,
}: {
  t: T;
  onPick: (t: T) => void;
}) {
  const texts = useServiceTexts();
  return (
    <button
      type="button"
      onClick={() => onPick(t)}
      className="group flex h-full flex-col items-stretch justify-start rounded-inner border border-[var(--line)] bg-surface-0 p-3.5 text-left text-sm transition hover:border-[var(--line-strong)] hover:bg-surface-2"
    >
      <div className="flex items-center gap-2.5 font-medium">
        <span className="grid h-8 w-8 place-items-center rounded-tile bg-surface-2 transition group-hover:scale-105">
          <BrandLogo id={t.id} size={18} />
        </span>
        {t.name}
      </div>
      <div className="mt-1 text-xs text-muted">{texts.description(t.id, t.description)}</div>
    </button>
  );
}

/** New service: infrastructure templates only (ready-made apps are made from "New app"). */
export function NewService({
  open,
  onClose,
  onCreated,
  onReadyApp,
}: {
  open: string | null;
  onClose: () => void;
  onCreated: () => void;
  onReadyApp: (id: string) => void;
}) {
  const { t } = useTranslation('services');
  const { data, error, reload } = useServiceTemplates();
  const [tpl, setTpl] = useState<Template | null>(null);
  useEffect(() => {
    if (!open || !data) return;
    const picked = data.templates.find((x) => x.id === open);
    if (picked && isReadyApp(picked)) {
      onClose();
      onReadyApp(picked.id);
    } else setTpl(picked ?? null);
  }, [open, data]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = () => {
    setTpl(null);
    onClose();
  };
  return (
    <Modal open={!!open} onClose={close} title={tpl ? t('new.titleTemplate', { name: tpl.name }) : t('new.title')}>
      {tpl ? (
        <NewServiceForm key={tpl.id} tpl={tpl} onBack={() => setTpl(null)} onCreated={() => (onCreated(), close())} />
      ) : !data ? (
        <LoadGate error={error} onRetry={reload} variant="section" />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {data.templates
            .filter((x) => !isReadyApp(x))
            .map((x) => (
              <TemplateCard key={x.id} t={x} onPick={setTpl} />
            ))}
        </div>
      )}
    </Modal>
  );
}

const defaultSlug = (t: Template) => (t.id === 'uptime-kuma' ? 'uptime' : t.id === 'postgres' ? 'db' : t.id);

/** Name, short name, domain (web templates), size, server; creates the service and opens its page. */
export function NewServiceForm({
  tpl,
  onBack,
  onCreated,
}: {
  tpl: Template;
  onBack: () => void;
  onCreated?: () => void;
}) {
  const { t } = useTranslation(['services', 'common']);
  const texts = useServiceTexts();
  const navigate = useNavigate();
  const { state } = useAppState();
  const [name, setName] = useState(tpl.name);
  const [slug, setSlug] = useState(defaultSlug(tpl));
  const [domain, setDomain] = useState('');
  const [server, setServer] = useState('');
  const [size, setSize] = useState(tpl.defaultSize ?? '');
  const [mode, setMode] = useState(tpl.defaultMode ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const suffix = state.domainSuffix;
  // Services with a connection are linked to apps by their short name.
  const linkable = !isReadyApp(tpl) && !!tpl.tcp;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api('/services', {
        method: 'POST',
        body: {
          template: tpl.id,
          name,
          slug,
          domain,
          server,
          ...(tpl.sizes ? { size } : {}),
          ...(tpl.modes ? { mode } : {}),
        },
      });
      onCreated?.();
      navigate(servicePath({ slug, category: tpl.category }));
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const example = `${slug || t('new.slugExample')}.${suffix}`;
  return (
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-muted">{texts.description(tpl.id, tpl.description)}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('common:fields.name')}>
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field
          label={t('common:fields.shortName')}
          hint={linkable ? t('new.slugHint', { name: `hangar-svc-${slug || '…'}` }) : undefined}
        >
          <input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} />
        </Field>
      </div>
      {tpl.web && (
        <>
          <Field label={t('common:fields.domain')} hint={suffix ? t('new.domainHint', { domain: example }) : undefined}>
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder={suffix ? example : 'stats.example.com'}
            />
          </Field>
          <DomainCheck domain={fullDomain(domain, suffix, slug && suffix ? `${slug}.${suffix}` : '')} server={server} />
        </>
      )}
      {tpl.sizes && (
        <Field label={t('common:fields.memory')} hint={t('new.memoryHint')} group>
          <SizePicker t={tpl} size={size} mode={mode} onSize={setSize} onMode={setMode} />
        </Field>
      )}
      <ServerPicker value={server} onChange={setServer} hint={linkable ? t('new.serverHint') : undefined} />
      {linkable && <Notice>{t('new.privateNotice')}</Notice>}
      {tpl.firstRun && <Notice tone="warn">{texts.firstRun(tpl.id, tpl.firstRun)}</Notice>}
      <ErrorBox error={err} />
      <div className="flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          ← {t('common:actions.back')}
        </Button>
        <Button variant="primary" type="submit" loading={busy}>
          {t('common:actions.create')}
        </Button>
      </div>
    </form>
  );
}
