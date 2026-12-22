// Runs in the network of a database that only speaks TCP (MariaDB, Redis) and
// passes its connection to the other server on to the link's socket
// (failover-engine.ts bridge()).

import net from 'node:net';
import { join } from './failover-link.ts';

const [port, socket] = [Number(process.argv[2]), process.argv[3]];
net
  .createServer({ allowHalfOpen: true }, (s) => {
    s.on('error', () => s.destroy());
    const to = net.connect({ path: socket, allowHalfOpen: true });
    to.on('error', () => s.destroy());
    join(s, to);
  })
  .listen(port, '127.0.0.1');
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));
