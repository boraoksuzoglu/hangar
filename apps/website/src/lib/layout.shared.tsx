import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { WordmarkImage } from '@/components/logo';
import { GITHUB_URL } from './site';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: { title: <WordmarkImage size={28} />, url: '/' },
    githubUrl: GITHUB_URL,
  };
}
