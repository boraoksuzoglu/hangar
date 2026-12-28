// WireGuard with real traffic, on a plain Ubuntu server: devices with their
// own network, which reach the server and nothing else, connect with the file
// the panel gives. What they may reach works, everything else is refused.
// Then a WireGuard set up by hand is taken over, with its devices connected
// and none of their settings changed, and put back when that fails.
//
//   sudo env "PATH=$PATH" node tests/ci/e2e-vpn.mjs --throwaway-machine
//
// DESTRUCTIVE: it installs Hangar, WireGuard's tools and firewall rules on
// this machine and removes none of it. Run it only on a machine you throw
// away afterwards (.github/workflows/e2e.yml). Needs: Ubuntu, Docker, Node 24.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { panelClient } from './panel-client.mjs';

if (!process.argv.includes('--throwaway-machine') || process.getuid?.() !== 0 || fs.existsSync('/opt/hangar')) {
  console.error('refusing to run: root on a fresh machine to throw away only (--throwaway-machine)');
  process.exit(2);
}

const SRC = path.resolve(import.meta.dirname, '../..');
const PORT = 54000;
const { must, api, freshCode, firstAdmin } = panelClient(`localhost:${PORT}`, () => PORT);

let passed = 0;
let failed = 0;
const step = (s) => console.log(`\n=== ${s}`);
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${detail}`}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, env = {}) =>
  execFileSync('bash', ['-c', cmd], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1 << 26,
    env: { ...process.env, ...env },
  }).trim();
const trySh = (cmd, env) => {
  try {
    return sh(cmd, env);
  } catch (e) {
    return `error: ${`${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message}`;
  }
};
/** Runs it with its output on the screen; true if it ended well. */
const loud = (cmd, env = {}) =>
  spawnSync('bash', ['-c', cmd], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...env } })
    .status === 0;
async function until(what, seconds, fn) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return console.log(`(waited ${seconds} s for ${what})`);
    await sleep(1000);
  }
}
const cli = (args) =>
  sh(`docker exec hangar-core-1 node --disable-warning=ExperimentalWarning apps/server/src/cli.ts ${args}`);

// ---- devices: a network of their own each, with one cable to the server ----

const cable = { phone: '198.51.100.1', laptop: '198.51.100.5' };
function plugIn(name) {
  const server = cable[name];
  const own = server.replace(/\d+$/, (n) => String(Number(n) + 1));
  sh(`ip netns add ${name}
    ip link add v-${name} type veth peer name eth0 netns ${name}
    ip addr add ${server}/30 dev v-${name}; ip link set v-${name} up
    ip -n ${name} addr add ${own}/30 dev eth0; ip -n ${name} link set eth0 up; ip -n ${name} link set lo up
    mkdir -p /etc/netns/${name}; echo 'nameserver 1.1.1.1' > /etc/netns/${name}/resolv.conf`);
}
const on = (name, cmd) => trySh(`ip netns exec ${name} ${cmd}`);
/** Connects a device with its file, as wg-quick on a computer does. The name server is set above. */
function connect(name, conf) {
  const file = `/run/${name}.conf`;
  if (fs.existsSync(file)) on(name, `wg-quick down ${file}`);
  fs.writeFileSync(file, conf.replace(/^DNS = .*\n/m, ''), { mode: 0o600 });
  return on(name, `wg-quick up ${file}`);
}

const PROBE = `
const net = require('node:net');
const [host, port, say, atLeast] = process.argv.slice(1);
const t = Date.now();
let got = 0, first = '';
const end = (s) => { console.log(s + ' after ' + (Date.now() - t) + ' ms'); process.exit(0); };
const s = net.connect({ host, port: Number(port) }, () => s.write(Buffer.from(say, 'hex')));
s.on('data', (d) => { first ||= d.toString('latin1').slice(0, 20); got += d.length; if (got >= Number(atLeast)) end('answer ' + JSON.stringify(first) + ' ' + got); });
s.on('error', (e) => end(e.code));
setTimeout(() => end('silence'), 20000);`;
const hex = (s) => Buffer.from(s, 'latin1').toString('hex');
/** Opens a connection from a device, says something and tells what came back. */
const probe = (name, host, port, say = 'x', atLeast = 1) =>
  on(name, `node -e '${PROBE.replaceAll("'", `'"'"'`)}' ${host} ${port} ${hex(say)} ${atLeast}`);
const redis = (name, host) => probe(name, host, 6379, 'PING\r\n');
// Hangar's own asks for its password: that is an answer too.
const isRedis = (s) => /\+PONG|-NOAUTH/.test(s);
// What a PostgreSQL client asks first: do you speak TLS? One letter comes back.
const postgres = (name, host) => probe(name, host, 5432, '\x00\x00\x00\x08\x04\xd2\x16\x2f');
const isPostgres = (s) => /answer "[NS]" 1 /.test(s);
/** Refused, not left waiting: at once, or at the second packet (Linux limits how often it says so). */
const refused = (s) => /^E[A-Z]+ after \d{1,4} ms$/.test(s);
const web = (name, url, more = '') =>
  on(name, `curl -s -o /dev/null -m 20 -w '%{http_code} %{errormsg}' ${more} ${url}`);
const online = (name) => web(name, 'https://example.com/').startsWith('200');

/** What there is to see when something does not work. */
const look = () =>
  [
    'docker ps -a --format "{{.Names}} {{.Status}}"',
    'docker logs --tail 60 hangar-core-1 2>&1',
    'docker logs --tail 60 hangar-agent-1 2>&1',
    'docker logs --tail 60 hangar-vpn 2>&1',
    'docker exec hangar-vpn nft list ruleset',
    'docker exec hangar-vpn sh -c "ip addr; ip rule; ip route show table all"',
    'docker exec hangar-vpn wg show wg0 latest-handshakes',
    'conntrack -L -p udp 2>/dev/null | grep 51820',
    'ip netns exec phone wg show all latest-handshakes; ip netns exec phone ip route show table all',
    'journalctl -u wg-quick@wg0 --no-pager | tail -n 40',
  ]
    .map((cmd) => `---- ${cmd}\n${trySh(cmd)}`)
    .join('\n');

async function main() {
  step('a server: ./install.sh, two databases, another container, a project');
  loud('apt-get install -yq wireguard-tools conntrack >/dev/null');
  sh('modprobe -r wireguard 2>/dev/null || true');
  const key = sh(`node ${SRC}/tools/age-keygen.mjs /run/backup.agekey`);
  const installed = loud(`${SRC}/install.sh`, {
    HANGAR_PANEL_URL: `http://localhost:${PORT}`,
    HANGAR_PROXY_MODE: 'none',
    HANGAR_BACKUP_AGE_RECIPIENT: /public key: (\S+)/.exec(key)[1],
    HANGAR_YES: '1',
    HANGAR_QUIET: '1',
  });
  if (!installed) throw new Error('install.sh failed');
  await until('the panel', 60, () => trySh(`curl -fs http://127.0.0.1:${PORT}/`).includes('<html'));
  await firstAdmin(sh('cat /opt/hangar/data/setup-url.txt').split('#token=')[1], 'admin@example.com');
  await must('POST', '/projects', { name: 'Shop', slug: 'shop' });
  cli('service create admin postgres cidb');
  cli('service create admin redis cicache');
  sh(`docker network create own
    docker run -d --name own-redis --network own redis:8-alpine`);
  const project = await until('the project', 600, async () => {
    const s = (await must('GET', '/projects/shop')).project.status;
    return ['running', 'error'].includes(s) && s;
  });
  check('the project runs', project === 'running', String(project));
  // A process of its own: this one stands still while it waits for a command.
  const program = "require('node:http').createServer((_, res) => res.end('the server itself')).listen(8099)";
  spawn('node', ['-e', program], { stdio: 'ignore' }).unref();

  step('WireGuard from the panel');
  for (const d of ['phone', 'laptop']) plugIn(d);
  check('a device alone has no way out', !online('phone'));
  await freshCode();
  const { id } = await must('POST', '/vpns', { endpoint: cable.phone });
  const vpn = () => must('GET', `/vpns/${id}`);
  let v = await vpn();
  check('it runs, on a server that never had it', v.state === 'running' && !v.pending, JSON.stringify(v));
  const map = (await must('GET', '/overview')).groups.filter((g) => g.type === 'vpn');
  check('it is on the map, with its memory', map.length === 1 && map[0].memBytes > 0, JSON.stringify(map));
  check(
    'only its UDP port is open',
    sh(`docker port hangar-vpn`)
      .split('\n')
      .every((l) => l.startsWith('51820/udp -> ')),
  );
  await must('POST', `/vpns/${id}/targets`, { kind: 'container', name: 'own-redis', port: 6379 });
  await must('POST', `/vpns/${id}/targets`, { kind: 'server', port: 8099 });
  v = await vpn();
  const target = (kind, name) => v.targets.find((t) => t.kind === kind && t.name === name);
  const [db, cache, own, self, shop] = [
    target('service', 'cidb'),
    target('service', 'cicache'),
    target('container', 'own-redis'),
    target('server', ''),
    target('project', 'shop'),
  ];
  const range = v.address.replace(/\d+$/, '');
  const phone = await must('POST', `/vpns/${id}/devices`, { name: 'Phone', internet: true, reach: [db.id, own.id] });
  const laptop = await must('POST', `/vpns/${id}/devices`, { name: 'Laptop', internet: false, reach: 'all' });
  const reach = (device, list) => must('PATCH', `/vpns/${id}/devices/${device.id}`, { reach: list });
  connect('phone', phone.conf);
  // Its cable leads to another address of the server.
  const laptopConf = laptop.conf.replace(cable.phone, cable.laptop);
  connect('laptop', laptopConf);

  step('what a device may reach');
  check('the internet, with names', online('phone'), web('phone', 'https://example.com/'));
  const big = 'https://nodejs.org/dist/v24.0.0/node-v24.0.0-linux-x64.tar.xz';
  const sum = 'curl -sfL -m 120 ' + big + ' | sha256sum';
  check('a large download, whole', on('phone', `bash -c '${sum}'`) === sh(sum));
  let r = postgres('phone', db.address);
  check('a database it was allowed', isPostgres(r), r);
  r = redis('phone', own.address);
  check('a container that is not Hangar’s', isRedis(r), r);
  sh(`head -c 20000000 /dev/zero | tr '\\0' x | docker exec -i own-redis redis-cli -x set big`);
  r = probe('phone', own.address, 6379, 'GET big\r\n', 20_000_000);
  check('20 MB out of a container', r.startsWith('answer'), r);
  r = postgres('laptop', shop.address);
  check('a project’s database', isPostgres(r), r);

  step('what it may not');
  for (const [what, device, host, port] of [
    ['a database it was not allowed', 'phone', cache.address, 6379],
    ['an address added later, without being asked', 'laptop', own.address, 6379],
    ['another port of an allowed address', 'phone', db.address, 22],
    ['the server itself', 'phone', v.address, 8099],
    ['a port of the server nobody allowed', 'phone', self.address, 8099],
    ['the other device', 'phone', `${range}3`, 22],
    ['that database’s real address', 'phone', sh(`docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' hangar-svc-cicache`), 6379], // prettier-ignore
    ['the way out of its network', 'phone', sh(`docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' 0-hangar-vpn`), 8099], // prettier-ignore
    ['the cloud’s credentials', 'phone', '169.254.169.254', 80],
    ['the cloud’s other address', 'phone', '168.63.129.16', 80],
  ]) {
    r = probe(device, host, port);
    check(`${what}: refused`, refused(r), r);
  }
  check('the cloud’s credentials are there without the VPN', !refused(trySh(`node -e '${PROBE.replaceAll("'", `'"'"'`)}' 169.254.169.254 80 ${hex('GET / HTTP/1.0\r\n\r\n')} 1`))); // prettier-ignore
  r = on('phone', `node -e '${PROBE.replaceAll("'", `'"'"'`)}' 2606:4700:4700::1111 443 78 1`);
  check('IPv6 around the VPN: refused', refused(r), r);
  check('the internet, for a device without it', !online('laptop'));
  check('ping', !on('phone', `ping -c 1 -W 3 ${v.address}`).startsWith('error'));

  step('changes while devices are connected');
  await reach(phone, [db.id, self.id]);
  r = web('phone', `http://${self.address}:8099/`);
  check('a port of the server, once allowed', r.startsWith('200'), r);
  r = redis('phone', own.address);
  check('taken away: refused', refused(r), r);
  check('the others are not touched', isRedis(redis('laptop', cache.address)));
  sh('docker rm -f own-redis; docker run -d --name own-redis --network own redis:8-alpine');
  await reach(phone, [db.id, own.id]);
  check('a container made anew is found', !!(await until('own-redis', 30, () => isRedis(redis('phone', own.address)))));
  await must('PATCH', `/vpns/${id}`, { extraPort: 443 });
  const over443 = laptopConf.replace(/^(Endpoint = .*):\d+$/m, '$1:443');
  connect('laptop', over443);
  r = redis('laptop', cache.address);
  check('through UDP 443', isRedis(r), r);
  await must('PATCH', `/vpns/${id}/devices/${laptop.id}`, { enabled: false });
  check('a device turned off gets nothing', !isRedis(redis('laptop', cache.address)));
  await must('PATCH', `/vpns/${id}/devices/${laptop.id}`, { enabled: true });
  check('and on again', !!(await until('the laptop', 60, () => isRedis(redis('laptop', cache.address)))));
  v = await vpn();
  const seen = v.devices.find((d) => d.name === 'Phone');
  check('the panel shows it online, with its traffic', seen.online && seen.down > 20_000_000, JSON.stringify(seen));
  const { uses } = await must('GET', `/vpns/${id}/uses`);
  const has = (device, title) => uses.some((u) => u.device === device && u.title === title);
  check('who used what: the phone its database and container', has('Phone', db.title) && has('Phone', own.title), JSON.stringify(uses)); // prettier-ignore
  check('and nothing that was refused', !has('Phone', cache.title) && !has('Laptop', own.title), JSON.stringify(uses));
  const { status } = await api('POST', '/vpns', {});
  check('a second one on the same server: refused', status === 409, String(status));

  step('databases that go away while the VPN is in their network');
  cli('service delete admin cidb --no-backup');
  cli('project delete admin shop --no-backup');
  v = await vpn();
  check('deleted, with their addresses', !v.targets.some((t) => ['cidb', 'shop'].includes(t.name)));
  const nets = sh('docker network ls --format "{{.Name}}"').split('\n');
  check('no network is left', !nets.some((n) => /shop|cidb/.test(n)), nets.join(' '));
  check('the rest still works', isRedis(redis('phone', own.address)) && online('phone'));

  step('Docker starts anew, without the panel');
  sh('docker stop hangar-core-1 hangar-agent-1; systemctl restart docker; docker start own-redis');
  check('the phone is back by itself', !!(await until('the phone', 90, () => online('phone'))), look());
  check('and its container', !!(await until('own-redis', 30, () => isRedis(redis('phone', own.address)))));
  sh('docker start hangar-agent-1 hangar-core-1');
  await until('the panel', 60, async () => (await api('GET', '/vpns').catch(() => ({}))).status === 200);

  step('removed');
  await freshCode();
  await must('DELETE', `/vpns/${id}`);
  check('its container and network are gone', !sh('docker ps -a; docker network ls').includes('hangar-vpn'));
  check('its key is not left on the disk', !fs.existsSync('/opt/hangar/vpn/vpn.json'));
  for (const d of ['phone', 'laptop']) on(d, `wg-quick down /run/${d}.conf`);

  await takeOver();
}

async function takeOver() {
  step('a WireGuard set up by hand, with a firewall and a container at its address');
  const keys = Object.fromEntries(
    ['server', 'phone', 'laptop'].map((n) => {
      const k = sh('wg genkey');
      return [n, { key: k, pub: sh(`echo ${k} | wg pubkey`) }];
    }),
  );
  const psk = sh('wg genpsk');
  const nat = (a) =>
    `iptables -${a} FORWARD -i %i -j ACCEPT; iptables -${a} FORWARD -o %i -j ACCEPT; iptables -t nat -${a} POSTROUTING -s 10.44.0.0/24 ! -o %i -j MASQUERADE; iptables -t nat -${a} PREROUTING -p udp --dport 443 -j REDIRECT --to-ports 51820`;
  const conf = `[Interface]
Address = 10.44.0.1/24
ListenPort = 51820
PrivateKey = ${keys.server.key}
PostUp = ${nat('A')}
PostDown = ${nat('D')}

# Phone
[Peer]
PublicKey = ${keys.phone.pub}
AllowedIPs = 10.44.0.2/32

# Laptop
[Peer]
PublicKey = ${keys.laptop.pub}
PresharedKey = ${psk}
AllowedIPs = 10.44.0.3/32
`;
  fs.writeFileSync('/etc/wireguard/wg0.conf', conf, { mode: 0o600 });
  sh(`sysctl -qw net.ipv4.ip_forward=1
    ufw allow 22/tcp; ufw allow 51820/udp; ufw --force enable
    systemctl enable --now wg-quick@wg0
    docker rm -f own-redis
    docker run -d --name own-redis --network own --restart unless-stopped -p 127.0.0.1:6379:6379 -p 10.44.0.1:6379:6379 redis:8-alpine`);
  const device = (name, address, more = '', port = 51820) => `[Interface]
PrivateKey = ${keys[name].key}
Address = ${address}/32

[Peer]
PublicKey = ${keys.server.pub}
${more}Endpoint = ${cable[name]}:${port}
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
`;
  connect('phone', device('phone', '10.44.0.2'));
  connect('laptop', device('laptop', '10.44.0.3', `PresharedKey = ${psk}\n`, 443));
  const works = (d) => online(d) && isRedis(redis(d, '10.44.0.1'));
  const both = () => works('phone') && works('laptop');
  check('both devices work with it', !!(await until('the devices', 30, both)));
  // The devices stay connected through all of what follows: nothing about them is touched again.

  step('taking it over fails: everything is as before');
  const blocker = spawn('node', ['-e', "require('node:dgram').createSocket('udp4').bind(443)"]);
  await sleep(1000);
  const take = () => loud(`${SRC}/hangar vpn import wg0`, { HANGAR_YES: '1' });
  check('it says so', !take());
  check('both devices work again', !!(await until('the devices', 90, both)));
  check('the old one still starts with the server', trySh('systemctl is-enabled wg-quick@wg0') === 'enabled');
  check('Hangar keeps nothing of it', (await must('GET', '/vpns')).vpns.length === 0);
  blocker.kill();
  await sleep(1000);

  step('taking it over');
  const from = Date.now();
  check('./hangar vpn import wg0', take());
  check('both devices work, with the settings they had', !!(await until('the devices', 90, both)));
  console.log(`(from the command to working devices: ${Math.round((Date.now() - from) / 1000)} s)`);
  const { vpns } = await must('GET', '/vpns');
  const v = await must('GET', `/vpns/${vpns[0].id}`);
  const names = v.devices.map((d) => `${d.name} ${d.address} ${d.internet}`).join(', ');
  check('their names and rights', names === 'Phone 10.44.0.2 true, Laptop 10.44.0.3 true', names);
  check('its ports', v.port === 51820 && v.extraPort === 443 && v.state === 'running');
  check('the old one is off', trySh('systemctl is-enabled wg-quick@wg0').includes('disabled'));
  check('its file is kept', fs.readFileSync('/etc/wireguard/wg0.conf', 'utf8') === conf);
  const r = probe('phone', '10.44.0.1', 8099);
  check('the rest of the server is closed now', refused(r), r);

  step('the server keeps the address, so the container can start there again');
  sh('ip link add vpn-address type dummy; ip addr add 10.44.0.1/32 dev vpn-address; ip link set vpn-address up');
  sh('docker restart own-redis');
  check('it starts, published where it was', sh('docker port own-redis').includes('10.44.0.1:6379'));
  check('the devices still reach it', !!(await until('own-redis', 30, both)));

  step('and back to the old one');
  await freshCode();
  await must('POST', `/vpns/${v.id}/stop`);
  sh('ip link del vpn-address; systemctl enable --now wg-quick@wg0; docker restart own-redis');
  check('both devices work', !!(await until('the devices', 90, both)));
}

let error = null;
try {
  await main();
} catch (e) {
  error = e;
  console.log(`\nFAIL ${e.message}\n${e.stderr ?? ''}`);
}
if (error || failed) console.log(look());
console.log(`\nPASSED ${passed}, FAILED ${failed + (error ? 1 : 0)}`);
process.exit(error || failed ? 1 : 0);
