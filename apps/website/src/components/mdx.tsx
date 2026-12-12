import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Callout } from 'fumadocs-ui/components/callout';
import { Card, Cards } from 'fumadocs-ui/components/card';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import type { MDXComponents } from 'mdx/types';
import type { ComponentProps } from 'react';

/**
 * Docs pages link to each other as `/docs/<page>#anchor`, without a language:
 * this adds the reader's language and the trailing slash of the static export
 * (`/tr/docs/<page>/#anchor`).
 */
export function localizeHref(href: string | undefined, lang: string) {
  if (!href || !/^\/docs(\/|$|#)/.test(href)) return href;
  const [path, hash] = href.split('#');
  const withSlash = path.endsWith('/') ? path : `${path}/`;
  return `/${lang}${withSlash}${hash !== undefined ? `#${hash}` : ''}`;
}

export function getMDXComponents(lang: string, components?: MDXComponents): MDXComponents {
  const A = defaultMdxComponents.a as (p: ComponentProps<'a'>) => React.ReactNode;
  return {
    ...defaultMdxComponents,
    a: (p: ComponentProps<'a'>) => <A {...p} href={localizeHref(p.href, lang)} />,
    Callout,
    Card: (p: ComponentProps<typeof Card>) => <Card {...p} href={localizeHref(p.href, lang)} />,
    Cards,
    Step,
    Steps,
    Tab,
    Tabs,
    ...components,
  };
}

export const useMDXComponents = (components?: MDXComponents) => getMDXComponents('en', components);
