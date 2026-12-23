// A group as an architecture canvas (/groups/:slug): one card per member
// (apps, services with their volumes, Supabase projects; a ready-made web app
// such as Umami is a service shown as an app) and per worker or
// cron job, dashed arrows for how they depend on each other (from the
// consumer to what it uses), laid out in layers (canvas-layout.ts). Pan by
// dragging the background, zoom with the wheel or the buttons, drag cards to
// arrange them; positions are kept on the group for everyone ("Reset
// layout" goes back to the automatic layout). A card opens a side panel with
// details and actions (also "Remove from group"); "Add members" adds resources.
// Loaded on demand (lazy) so the main bundle stays small.

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../../lib/api.ts';
import { GroupIcon } from '../../components/groups/index.ts';
import { EmptyState, ErrorState, Loading, usePoll } from '../../components/ui/index.ts';
import { type Graph } from './model.ts';
import { Canvas } from './Canvas.tsx';

// ---------------- the page ----------------

export default function GroupCanvasPage() {
  const { t } = useTranslation('groups');
  const { slug = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, reload } = usePoll(() => api<Graph>(`/groups/${slug}/graph`), 10_000, [slug]);
  const [notFound, setNotFound] = useState(false);
  useEffect(() => {
    setNotFound(false);
  }, [slug]);
  useEffect(() => {
    if (error && !data)
      api(`/groups/${slug}/graph`).catch((e) => setNotFound(e instanceof ApiError && e.status === 404));
  }, [error, data, slug]);

  const back = () => (window.history.length > 1 ? navigate(-1) : navigate('/apps'));
  return (
    <div
      className="relative h-[calc(100dvh-96px)] min-h-[480px] overflow-hidden rounded-card border border-[var(--line)]"
      style={{ background: 'color-mix(in srgb, var(--bg) 82%, transparent)' }}
    >
      {data ? (
        <Canvas key={slug} graph={data} reload={reload} onBack={back} />
      ) : notFound ? (
        <div className="grid h-full place-items-center p-6">
          <EmptyState
            className="w-full max-w-sm"
            icon={<GroupIcon size={20} />}
            title={t('canvas.notFound')}
            description={t('canvas.notFoundHint')}
            action={{ label: t('canvas.goBack'), onClick: back }}
          />
        </div>
      ) : error ? (
        <div className="grid h-full place-items-center p-6">
          <ErrorState className="w-full max-w-sm" error={error} onRetry={reload} />
        </div>
      ) : (
        <div className="grid h-full place-items-center">
          <Loading />
        </div>
      )}
    </div>
  );
}
