// Notification channels and the weekly report.

import { Hono } from 'hono';
import { audit } from '../lib/db.ts';
import { HttpError } from '../lib/errors.ts';
import { SUPPORTED_LOCALES, normalizeLocale } from '../lib/i18n.ts';
import { notifyLocale, setNotifyLocale } from '../lib/locale.ts';
import * as report from '../monitoring/report.ts';
import * as notifier from '../monitoring/notify.ts';
import { adminOnly, body, fresh, type Env } from './shared.ts';

export const notificationsRoutes = new Hono<Env>();

notificationsRoutes.get('/notifications', adminOnly, (c) =>
  c.json({
    ...notifier.publicSettings(),
    weeklyReport: report.reportSchedule(),
    locale: notifyLocale(),
    locales: SUPPORTED_LOCALES,
  }),
);

// The language of channel notifications and instance-wide mail.
notificationsRoutes.put('/notifications/locale', adminOnly, async (c) => {
  const b = await body(c);
  const locale = normalizeLocale(b.locale);
  if (!locale)
    throw new HttpError(400, 'LOCALE_UNSUPPORTED', {
      locale: String(b.locale ?? '').slice(0, 20),
      supported: SUPPORTED_LOCALES.join(', '),
    });
  setNotifyLocale(locale);
  audit(c.get('user').id, 'notify.locale', locale);
  return c.json({ ok: true, locale });
});

// Channels: changing where alerts go (or their secrets) needs a fresh
// login; the on/off switch and the events do not.
notificationsRoutes.post('/notifications/channels', adminOnly, async (c) => {
  fresh(c);
  return c.json({ channel: await notifier.createChannel(c.get('user'), await body(c)) });
});

notificationsRoutes.put('/notifications/channels/:id', adminOnly, async (c) => {
  const b = await body(c);
  if (Object.keys(b).some((k) => k !== 'enabled' && k !== 'events')) fresh(c);
  return c.json({ channel: await notifier.updateChannel(c.get('user'), Number(c.req.param('id')), b) });
});

notificationsRoutes.delete('/notifications/channels/:id', adminOnly, (c) => {
  fresh(c);
  notifier.deleteChannel(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

notificationsRoutes.post('/notifications/channels/:id/test', adminOnly, async (c) =>
  c.json({ channel: await notifier.testChannel(c.get('user'), Number(c.req.param('id'))) }),
);

// "Send test" in the form, before saving.
notificationsRoutes.post('/notifications/test', adminOnly, async (c) =>
  c.json(await notifier.testDraft(c.get('user'), await body(c))),
);

notificationsRoutes.post('/notifications/telegram/bot', adminOnly, async (c) =>
  c.json(await notifier.telegramBot((await body(c)).token)),
);

notificationsRoutes.post('/notifications/telegram/link', adminOnly, async (c) =>
  c.json(await notifier.telegramLink(c.get('user'), await body(c))),
);

notificationsRoutes.post('/notifications/weekly-report', adminOnly, async (c) =>
  c.json(await report.sendWeeklyReport()),
);
