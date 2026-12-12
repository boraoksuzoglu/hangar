import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Callout } from 'fumadocs-ui/components/callout';
import { Card, Cards } from 'fumadocs-ui/components/card';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import type { MDXComponents } from 'mdx/types';
import type { ComponentProps } from 'react';

/**
 * Docs pages link to each other as `/docs/<page>#anchor`: this adds the
 * trailing slash of the static export (`/docs/<page>/#anchor`).
 */
export function docsHref(href: string | undefined) {
  if (!href || !/^\/docs(\/|$|#)/.test(href)) return href;
  const [path, hash] = href.split('#');
  const withSlash = path.endsWith('/') ? path : `${path}/`;
  return `${withSlash}${hash !== undefined ? `#${hash}` : ''}`;
}

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  const A = defaultMdxComponents.a as (p: ComponentProps<'a'>) => React.ReactNode;
  return {
    ...defaultMdxComponents,
    a: (p: ComponentProps<'a'>) => <A {...p} href={docsHref(p.href)} />,
    Callout,
    Card: (p: ComponentProps<typeof Card>) => <Card {...p} href={docsHref(p.href)} />,
    Cards,
    Step,
    Steps,
    Tab,
    Tabs,
    ...components,
  };
}

export const useMDXComponents = getMDXComponents;
