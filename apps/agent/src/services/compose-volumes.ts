// The named volumes of a service template's compose.yml and where they are
// mounted (the panel's group canvas shows them under the service, like
// "postgres-data"). Only the shape Hangar's own templates use: top-level
// `volumes:` keys and `- name:/path[:ro]` items under each service.

export type ComposeVolume = { name: string; service: string; path: string };

export function composeVolumes(text: string): ComposeVolume[] {
  const named = new Set<string>();
  const mounts: ComposeVolume[] = [];
  let section = '';
  let service = '';
  let inVolumes = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      section = /^([A-Za-z0-9_-]+):/.exec(line)?.[1] ?? '';
      service = '';
      inVolumes = false;
      continue;
    }
    if (section === 'volumes') {
      const v = /^ {2}([A-Za-z0-9_.-]+):/.exec(line);
      if (v) named.add(v[1]);
      continue;
    }
    if (section !== 'services') continue;
    const s = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (s) {
      service = s[1];
      inVolumes = false;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      inVolumes = /^ {4}volumes:\s*$/.test(line);
      continue;
    }
    const m = inVolumes ? /^ {6}-\s*["']?([A-Za-z0-9_.-]+):(\/[^:"'\s]*)/.exec(line) : null;
    if (m && service) mounts.push({ name: m[1], service, path: m[2] });
  }
  return mounts.filter((m) => named.has(m.name));
}
