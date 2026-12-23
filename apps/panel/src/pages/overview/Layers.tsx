// Bottom: is everything all right, and which kinds the map shows.

import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Dot } from '../../components/ui/index.ts';
import { KIND, type Kind, type Node, type Overview } from './model.ts';

export function Layers({
  problems,
  nodes,
  hidden,
  setHidden,
  onProblem,
  style,
}: {
  problems: Overview['problems'];
  nodes: Node[];
  hidden: Set<Kind>;
  setHidden: (hidden: Set<Kind>) => void;
  onProblem: (key: string) => void;
  style?: CSSProperties;
}) {
  const { t } = useTranslation(['overview', 'common']);
  return (
    <div
      className="pointer-events-none order-3 mt-3 flex justify-center lg:absolute lg:right-0 lg:bottom-0 lg:left-0 lg:mt-0"
      style={style}
    >
      <div className="glass pointer-events-auto flex flex-wrap items-center justify-center gap-1 rounded-pill p-1.5 text-[12.5px]">
        {problems.length ? (
          <button
            className="flex items-center gap-2 rounded-pill bg-[var(--bad)]/[0.14] px-3 py-1.5 text-[var(--bad-text)]"
            onClick={() => onProblem(problems[0].key)}
          >
            <Dot color="var(--bad)" pulse size={7} />
            {t('legend.problems', { count: problems.length })}
          </button>
        ) : (
          <span className="flex items-center gap-2 rounded-pill bg-[var(--accent)]/[0.1] px-3 py-1.5 text-[var(--accent-text)]">
            <Dot color="var(--ok)" size={7} />
            {t('legend.allGood')}
          </span>
        )}
        <span className="mx-1 h-4 w-px bg-surface-4" />
        {(['group', 'supabase', 'app', 'service', 'other'] as Kind[])
          .filter((k) => k !== 'group' || nodes.some((x) => x.kind === 'group'))
          .map((k) => {
            const off = hidden.has(k);
            return (
              <button
                key={k}
                onClick={() => {
                  const s = new Set(hidden);
                  if (off) s.delete(k);
                  else s.add(k);
                  setHidden(s);
                }}
                className={`flex items-center gap-2 rounded-pill px-3 py-1.5 transition ${off ? 'text-muted opacity-50' : 'bg-surface-3'}`}
                aria-pressed={!off}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full border-2"
                  style={{ borderColor: KIND[k].color, background: off ? 'transparent' : `${KIND[k].color}66` }}
                />
                {k === 'other' ? t('legend.other') : t(`kinds.${k}`)}
                <span className="text-muted tabular-nums">{nodes.filter((x) => x.kind === k).length}</span>
              </button>
            );
          })}
        <span className="mx-1 hidden h-4 w-px bg-surface-4 min-[1360px]:block" />
        <span className="hidden items-center gap-2 px-2 text-muted min-[1360px]:flex">
          <span className="h-[2px] w-5 rounded-full bg-[var(--cyan)]" /> {t('legend.linked')}
        </span>
        <span className="hidden items-center gap-2 pr-2 text-muted min-[1360px]:flex">
          <span className="h-[2px] w-5 rounded-full bg-[repeating-linear-gradient(90deg,var(--accent-line)_0_2px,transparent_2px_7px)]" />{' '}
          {t('legend.running')}
        </span>
      </div>
    </div>
  );
}
