import type { Metadata } from 'next';
import { Footer, Header } from '@/components/landing/chrome';
import { LightSection, SupabaseSection } from '@/components/landing/supabase';
import { Backups, Craft, Hero, How, Mcp, More, OpenSource, Showcase } from '@/components/landing/sections';
import { GroupsSection } from '@/components/landing/groups';
import { ServersSection } from '@/components/landing/servers';
import { pageMetadata } from '@/lib/metadata';
import { t } from '@/messages';

export const metadata: Metadata = pageMetadata({
  path: '',
  title: t.meta.title,
  description: t.meta.description,
  image: '/og/home.png',
  absoluteTitle: true,
});

export default function Home() {
  return (
    <>
      <div className="hangar-bg" aria-hidden />
      <Header />
      <main id="main">
        <Hero />
        <SupabaseSection />
        <LightSection />
        <Craft />
        <ServersSection />
        <GroupsSection />
        <How />
        <Showcase />
        <Mcp />
        <Backups />
        <More />
        <OpenSource />
      </main>
      <Footer />
    </>
  );
}
