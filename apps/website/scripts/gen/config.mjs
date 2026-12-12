// Configuration reference: generated from hangar.env.example (the file the
// installer's settings are documented in). Until that file exists the
// generator falls back to env-fallback.mjs.
//
// hangar.env.example format (written by `pnpm gen:env-example`), read loosely:
//   # ---- Section title ----        (or "## Section title")
//   # Description line(s) of the next variable
//   #HANGAR_X=default                (commented out: the default, shown)
//   #HANGAR_Y=                       (no default: unset)
//   HANGAR_Z=value                   (set in the file)
import fs from 'node:fs';
import path from 'node:path';
import { BANNER_MD, DOCS, REPO, code, front, mdx, write } from './util.mjs';
import { FALLBACK_SOURCE, SECTIONS } from './env-fallback.mjs';

const CANDIDATES = ['hangar.env.example', 'config/hangar.env.example', 'compose/hangar.env.example'];

function parseExample(text) {
  const sections = [];
  let current = { title: 'General', vars: [] };
  let notes = [];
  const flush = () => {
    if (current.vars.length) sections.push(current);
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      notes = [];
      continue;
    }
    const sec =
      /^#{1,3}\s*(?:[-=#]{2,}\s*)?([A-Za-z][^=]*?)\s*[-=#]{2,}\s*$/.exec(line) ?? /^##+\s+([^=]+)$/.exec(line);
    if (sec && !/^#\s*[A-Z][A-Z0-9_]*=/.test(line)) {
      flush();
      current = { title: sec[1].trim(), vars: [] };
      notes = [];
      continue;
    }
    const v = /^(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (v) {
      const value = v[3].replace(/^(["'])(.*)\1$/, '$2');
      // Commented out or not, the value is what Hangar uses when the line is left as it is.
      current.vars.push([v[2], value, notes.join(' '), '']);
      notes = [];
      continue;
    }
    if (line.startsWith('#')) {
      const t = line.replace(/^#+\s?/, '');
      if (!/^[-=#\s]*$/.test(t)) notes.push(t);
    }
  }
  flush();
  return sections;
}

const T = {
  en: {
    title: 'Configuration reference',
    description: 'Every setting of hangar.env, the file the installer writes.',
    intro: `Hangar reads its settings from \`$HANGAR_HOME/hangar.env\` (default \`/opt/hangar/hangar.env\`, mode 600), written by \`install.sh\`. Most things are set in the panel instead; this file holds what the processes need before the panel exists. After editing it, apply the change with \`sudo ./hangar up\` in the Hangar folder. On a joined server, the same file holds that server's settings.`,
    cols: ['Variable', 'Default', 'Description'],
    example: 'example',
    unset: 'unset',
  },
  tr: {
    title: 'Yapılandırma başvurusu',
    description: 'Kurulumun yazdığı hangar.env dosyasındaki her ayar.',
    intro: `Hangar ayarlarını \`$HANGAR_HOME/hangar.env\` dosyasından okur (varsayılan \`/opt/hangar/hangar.env\`, izin 600); dosyayı \`install.sh\` yazar. Çoğu şey bunun yerine panelden ayarlanır; bu dosyada süreçlerin panel açılmadan önce bilmesi gerekenler durur. Düzenledikten sonra değişikliği Hangar klasöründe \`sudo ./hangar up\` ile uygula. Katılmış bir sunucuda aynı dosya o sunucunun ayarlarını tutar.

Açıklamalar, kaynak dosyadaki haliyle İngilizcedir.`,
    cols: ['Değişken', 'Varsayılan', 'Açıklama'],
    example: 'örnek',
    unset: 'boş',
  },
};

function page(lang, sections, source) {
  const L = T[lang];
  const out = [front({ title: L.title, description: L.description }), BANNER_MD(source), '', L.intro, ''];
  for (const s of sections) {
    out.push(`## ${mdx(s.title)}`, '', `| ${L.cols.join(' | ')} |`, '| --- | --- | --- |');
    for (const [name, def, desc, example] of s.vars) {
      const d = def ? code(def) : `_${L.unset}_`;
      const ex = example ? ` (${L.example}: ${code(example)})` : '';
      out.push(`| ${code(name)} | ${d} | ${mdx(desc)}${ex} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

export async function genConfig() {
  const found = CANDIDATES.find((f) => fs.existsSync(path.join(REPO, f)));
  let sections;
  let source;
  if (found) {
    sections = parseExample(fs.readFileSync(path.join(REPO, found), 'utf8'));
    source = found;
    if (!sections.length) throw new Error(`${found}: no variables found`);
  } else {
    sections = SECTIONS.map((s) => ({ title: s.title, vars: s.vars.map(([n, d, desc]) => [n, d, desc, '']) }));
    source = FALLBACK_SOURCE;
  }
  return [
    write(path.join(DOCS, 'configuration.mdx'), page('en', sections, source)),
    write(path.join(DOCS, 'configuration.tr.mdx'), page('tr', sections, source)),
  ];
}
