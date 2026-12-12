import { t } from '@/messages';
import { ArrowLink, Section } from './chrome';
import { ServerMap } from './server-map';

// Several servers, shown the way the panel shows them: the Overview map,
// live and clickable, with made-up resources.
export function ServersSection() {
  const s = t.servers;
  return (
    <Section id="servers" eyebrow={s.eyebrow} title={s.title} lead={s.lead}>
      <div className="mt-12 -mx-3 sm:-mx-4 xl:-mx-16">
        <ServerMap m={s.map} />
      </div>
      <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-2xl text-xs leading-relaxed text-[var(--muted)]">{s.hint}</p>
        <ArrowLink href="/docs/servers/">{s.docs}</ArrowLink>
      </div>
    </Section>
  );
}
