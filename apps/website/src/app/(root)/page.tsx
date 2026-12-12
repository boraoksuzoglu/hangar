import type { Metadata } from 'next';
import { LOCALES, defaultLocale, locales } from '@/lib/i18n';
import { SITE_URL } from '@/lib/site';

// A static export cannot redirect on the server, so `/` picks the language
// in the browser: the one chosen on the site before, else the browser's,
// else English. Without JavaScript the meta refresh goes to English.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'Hangar',
  robots: { index: false, follow: true },
  alternates: {
    canonical: `/${defaultLocale}/`,
    languages: {
      ...Object.fromEntries(locales.map((l) => [LOCALES[l].htmlLang, `/${l}/`])),
      'x-default': '/',
    },
  },
};

const script = `(function(){var L=${JSON.stringify(locales)},l;try{l=localStorage.getItem('hangar-site-lang')}catch(e){}
if(L.indexOf(l)<0){l=(navigator.languages||[navigator.language]).map(function(x){return String(x).slice(0,2).toLowerCase()}).filter(function(x){return L.indexOf(x)>=0})[0]||${JSON.stringify(defaultLocale)}}
location.replace('/'+l+'/'+location.search+location.hash)})()`;

export default function RootRedirect() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: script }} />
      <noscript>
        <meta httpEquiv="refresh" content={`0;url=/${defaultLocale}/`} />
      </noscript>
      <main style={{ padding: 32 }}>
        <p>
          {locales.map((l, i) => (
            <span key={l}>
              {i > 0 && ' · '}
              <a href={`/${l}/`} style={{ color: '#cdf25f' }}>
                {LOCALES[l].name}
              </a>
            </span>
          ))}
        </p>
      </main>
    </>
  );
}
