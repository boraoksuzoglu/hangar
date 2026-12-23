// The language choice, in the same segmented style as the theme switch: the
// account menu, the mobile drawer, Account → Language and the screens before
// sign-in. More than three languages turn it into a select.
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api.ts';
import { useAppState } from '../lib/app-state.ts';
import { Segmented } from '../components/Segmented.tsx';
import { LOCALES, setLocale, useLocale, type Locale } from './index.ts';

export function LanguageSwitch({ size = 'md', className = '' }: { size?: 'sm' | 'md'; className?: string }) {
  const { t } = useTranslation('common');
  const locale = useLocale();
  const { state } = useAppState();
  const change = (code: Locale) => {
    void setLocale(code);
    // Saved to the account too, so every device opens in it. A server
    // without the setting answers 404: the browser's choice still holds.
    if (state.user) api('/account', { method: 'PATCH', body: { locale: code } }).catch(() => {});
  };
  if (LOCALES.length > 3)
    return (
      <select
        aria-label={t('language.label')}
        value={locale}
        onChange={(e) => change(e.target.value as Locale)}
        className={className}
      >
        {LOCALES.map((l) => (
          <option key={l.code} value={l.code} lang={l.code}>
            {l.name}
          </option>
        ))}
      </select>
    );
  return (
    <Segmented
      label={t('language.label')}
      size={size}
      className={className}
      value={locale}
      onChange={change}
      options={LOCALES.map((l) => ({ id: l.code, label: <span lang={l.code}>{l.name}</span> }))}
    />
  );
}
