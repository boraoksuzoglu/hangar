import { t } from '@/messages';
import { ArrowLink, Section } from './chrome';
import { GroupCanvas } from './group-canvas';

// Groups, shown the way the panel shows one: the group canvas, live and
// draggable, with two made-up groups (the server map's group cards open them).
export function GroupsSection() {
  const s = t.groups;
  return (
    <Section id="groups" eyebrow={s.eyebrow} title={s.title} lead={s.lead}>
      <div className="mt-12 -mx-3 sm:-mx-4 xl:-mx-16">
        <GroupCanvas m={s.canvas} />
      </div>
      <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="max-w-2xl text-xs leading-relaxed text-[var(--muted)]">{s.hint}</p>
        <ArrowLink href="/docs/concepts/#groups">{s.docs}</ArrowLink>
      </div>
    </Section>
  );
}
