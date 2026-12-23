// Which server the map shows (only with more than one).

import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { Hub } from './model.ts';

export function ServerSwitcher({
  hubs,
  current,
  onView,
  style,
}: {
  hubs: Hub[];
  current: 'all' | number;
  onView: (view: 'all' | number) => void;
  style?: CSSProperties;
}) {
  const { t } = useTranslation('overview');
  return (
    <div
      className="order-2 mt-2 flex justify-center lg:pointer-events-none lg:absolute lg:top-0 lg:right-0 lg:left-0 lg:mt-0"
      style={style}
    >
      <div className="glass pointer-events-auto flex items-center gap-0.5 rounded-control p-1 text-[12.5px]">
        {[{ id: 'all' as const, name: t('hub.allServers'), online: true }, ...hubs].map((x) => {
          const on = current === x.id;
          return (
            <button
              key={String(x.id)}
              onClick={() => onView(x.id)}
              className={`flex items-center gap-1.5 rounded-control-sm px-3 py-1.5 transition ${on ? 'bg-tab font-semibold text-tab-ink' : 'text-muted hover:text-strong'}`}
            >
              {x.id !== 'all' && (
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ background: x.online ? 'var(--ok)' : 'var(--bad)' }}
                />
              )}
              {x.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}
