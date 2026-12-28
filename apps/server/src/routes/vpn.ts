// WireGuard: for admins, a device is a way into the servers.

import { Hono } from 'hono';
import * as vpn from '../vpn/vpn.ts';
import { adminOnly, body, fresh, type Env } from './shared.ts';

export const vpnRoutes = new Hono<Env>();

vpnRoutes.get('/vpns', adminOnly, (c) => c.json({ vpns: vpn.listVpns() }));
vpnRoutes.post('/vpns', adminOnly, async (c) => {
  fresh(c);
  return c.json(await vpn.createVpn(c.get('user'), await body(c)), 201);
});
vpnRoutes.post('/vpns/import', adminOnly, async (c) => {
  fresh(c);
  const { server, conf } = await body(c);
  return c.json(vpn.importVpn(c.get('user'), { server, conf }), 201);
});
vpnRoutes.get('/vpns/:id', adminOnly, async (c) => c.json(await vpn.vpnView(Number(c.req.param('id')))));
vpnRoutes.get('/vpns/:id/uses', adminOnly, (c) => c.json(vpn.vpnUses(Number(c.req.param('id')))));
vpnRoutes.get('/vpns/:id/containers', adminOnly, async (c) =>
  c.json(await vpn.containersFor(Number(c.req.param('id')))),
);
vpnRoutes.patch('/vpns/:id', adminOnly, async (c) => {
  await vpn.updateVpn(c.get('user'), Number(c.req.param('id')), await body(c));
  return c.json({ ok: true });
});
vpnRoutes.post('/vpns/:id/start', adminOnly, async (c) => {
  await vpn.startVpn(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
vpnRoutes.post('/vpns/:id/stop', adminOnly, async (c) => {
  await vpn.stopVpn(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});
vpnRoutes.delete('/vpns/:id', adminOnly, async (c) => {
  fresh(c);
  await vpn.deleteVpn(c.get('user'), Number(c.req.param('id')));
  return c.json({ ok: true });
});

// A device's file is in the answer of the first and the third, and nowhere else.
vpnRoutes.post('/vpns/:id/devices', adminOnly, async (c) => {
  fresh(c);
  return c.json(await vpn.addDevice(c.get('user'), Number(c.req.param('id')), await body(c)), 201);
});
vpnRoutes.patch('/vpns/:id/devices/:device', adminOnly, async (c) => {
  fresh(c);
  const { id, device } = c.req.param();
  return c.json(await vpn.updateDevice(c.get('user'), Number(id), Number(device), await body(c)));
});
vpnRoutes.post('/vpns/:id/devices/:device/renew', adminOnly, async (c) => {
  fresh(c);
  const { id, device } = c.req.param();
  return c.json(await vpn.renewDevice(c.get('user'), Number(id), Number(device)));
});
vpnRoutes.delete('/vpns/:id/devices/:device', adminOnly, async (c) => {
  const { id, device } = c.req.param();
  return c.json(await vpn.removeDevice(c.get('user'), Number(id), Number(device)));
});

vpnRoutes.post('/vpns/:id/targets', adminOnly, async (c) => {
  fresh(c);
  vpn.addTarget(c.get('user'), Number(c.req.param('id')), await body(c));
  return c.json({ ok: true }, 201);
});
vpnRoutes.delete('/vpns/:id/targets/:target', adminOnly, async (c) => {
  const { id, target } = c.req.param();
  return c.json(await vpn.removeTarget(c.get('user'), Number(id), Number(target)));
});
