// Finds out how to build a repository.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AgentError } from '../supabase/projects.ts';
import { isLaravel, isPhp, PHP_PORT, phpApp, phpDockerfile, phpIgnore, type FrontEnd } from './php.ts';

// ---------------- detection + templates ----------------

type Plan = {
  kind: 'dockerfile' | 'node' | 'php' | 'static';
  dockerfile: string; // path of the Dockerfile to use
  containerPort: number | null; // null: from the image (EXPOSE) or 3000
  summary: string;
  framework?: string; // for the panel's logo: nextjs, node, laravel, php, vite, react, html, docker
};

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function readJson(file: string): Promise<any> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

function nodeImage(pkg: any) {
  const m = /(\d+)/.exec(String(pkg?.engines?.node ?? ''));
  const major = m ? Number(m[1]) : 22;
  return `node:${[18, 20, 22, 24].includes(major) ? major : 22}-alpine`;
}

function packageManager(ctx: string): { install: string; run: (s: string) => string; name: string } {
  if (existsSync(path.join(ctx, 'pnpm-lock.yaml')))
    return { name: 'pnpm', install: 'pnpm install --frozen-lockfile', run: (s) => `pnpm run ${s}` };
  if (existsSync(path.join(ctx, 'yarn.lock')))
    return { name: 'yarn', install: 'yarn install --frozen-lockfile', run: (s) => `yarn run ${s}` };
  if (existsSync(path.join(ctx, 'bun.lockb')) || existsSync(path.join(ctx, 'bun.lock')))
    return { name: 'npm', install: 'npm install', run: (s) => `npm run ${s}` };
  if (existsSync(path.join(ctx, 'package-lock.json')))
    return { name: 'npm', install: 'npm ci', run: (s) => `npm run ${s}` };
  return { name: 'npm', install: 'npm install', run: (s) => `npm run ${s}` };
}

// Build env reaches RUN steps as a BuildKit secret (not stored in layers).
const WITH_ENV = `[ -f /run/secrets/buildenv ] && . /run/secrets/buildenv;`;

const SECRET = '--mount=type=secret,id=buildenv,required=false';

const STATIC_CADDYFILE = `:80 {
\troot * /srv
\tencode gzip zstd
\ttry_files {path} {path}/ {path}.html /index.html
\tfile_server
}`;

// url: the app's public address, for frameworks that keep it in a setting.
export async function detect(
  ctx: string,
  buildType: string,
  workDir: string,
  outputDir: string,
  url?: string,
): Promise<Plan> {
  const has = (f: string) => existsSync(path.join(ctx, f));
  if ((buildType === 'auto' && has('Dockerfile')) || buildType === 'dockerfile') {
    if (!has('Dockerfile')) throw new AgentError(400, 'build type is "dockerfile" but the repo has no Dockerfile');
    return {
      kind: 'dockerfile',
      dockerfile: path.join(ctx, 'Dockerfile'),
      containerPort: null,
      summary: 'Dockerfile from the repository',
      framework: 'docker',
    };
  }
  const pkg = has('package.json') ? await readJson(path.join(ctx, 'package.json')) : null;
  if (has('package.json') && !pkg) throw new AgentError(400, 'package.json is not valid JSON');
  const df = path.join(workDir, 'Dockerfile.hangar');
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const scripts = pkg?.scripts ?? {};
  const outDirs = outputDir ? [outputDir] : ['dist', 'build', 'out', 'public', '.'];
  if (outputDir && (outputDir.includes('..') || outputDir.startsWith('/')))
    throw new AgentError(400, 'invalid output directory');

  const hasIgnore = has('.dockerignore');
  const ignore = (text: string) => (hasIgnore ? undefined : fs.writeFile(path.join(ctx, '.dockerignore'), text));

  // A "start" that only runs a dev server (CRA, Vite, Angular, Vue CLI…)
  // means a front-end app: build it and serve the files.
  const devServerStart =
    /^\s*(react-scripts start|vite(\s|$)|ng serve|vue-cli-service serve|parcel(\s|$)|webpack(-dev-server| serve))/.test(
      scripts.start ?? '',
    );
  const isNodeServer =
    pkg &&
    buildType !== 'static' &&
    buildType !== 'php' &&
    ((scripts.start && !devServerStart) || deps.next || buildType === 'node');

  // PHP: Laravel first (its package.json only builds the front end); other
  // PHP only when the repository is not a Node server.
  if (buildType === 'php' || (buildType === 'auto' && (isLaravel(ctx) || (isPhp(ctx) && !isNodeServer)))) {
    if (!isPhp(ctx))
      throw new AgentError(400, 'build type is "php" but the repo has no composer.json and no index.php');
    const app = await phpApp(ctx, outputDir).catch((e) => {
      throw new AgentError(400, (e as Error).message);
    });
    const buildScript = ['build', 'production', 'prod'].find((s) => scripts[s]);
    let frontEnd: FrontEnd | null = null;
    if (pkg && buildScript) {
      const pm = packageManager(ctx);
      // Next to PHP, which is Debian: not the Alpine image.
      frontEnd = { image: nodeImage(pkg).replace('-alpine', '-slim'), install: pm.install, build: pm.run(buildScript) };
    }
    await ignore(phpIgnore(app));
    await fs.writeFile(df, phpDockerfile(app, { secret: SECRET, withEnv: WITH_ENV, shq, frontEnd, url }));
    return {
      kind: 'php',
      dockerfile: df,
      containerPort: PHP_PORT,
      summary: `PHP ${app.version} (${app.framework === 'laravel' ? 'Laravel' : app.symfony ? 'Symfony' : 'plain'}, FrankenPHP${frontEnd ? ', front end built with Node' : ''}), web root /${app.root}`,
      framework: app.framework,
    };
  }

  await ignore('node_modules\n.git\n.next\n.env*\n');
  if (isNodeServer) {
    const pm = packageManager(ctx);
    const start = scripts.start ? pm.run('start') : 'npx next start';
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        `FROM ${nodeImage(pkg)}`,
        'WORKDIR /app',
        'RUN corepack enable 2>/dev/null || true',
        'COPY . .',
        `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.install}`)}`,
        scripts.build ? `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.run('build')}`)}` : '',
        'ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0',
        'EXPOSE 3000',
        `CMD ["sh", "-c", ${JSON.stringify(start)}]`,
        '',
      ]
        .filter((l) => l !== '')
        .join('\n'),
    );
    return {
      kind: 'node',
      dockerfile: df,
      containerPort: 3000,
      summary: `Node (${deps.next ? 'Next.js' : 'server'}, ${pm.name}, ${nodeImage(pkg)})`,
      framework: deps.next ? 'nextjs' : 'node',
    };
  }

  if (pkg && scripts.build) {
    const pm = packageManager(ctx);
    const pick = outDirs
      .map((d) => `if [ -f ${shq(d)}/index.html ]; then cp -r ${shq(d)}/. /site/; exit 0; fi;`)
      .join(' ');
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        `FROM ${nodeImage(pkg)} AS build`,
        'WORKDIR /app',
        'RUN corepack enable 2>/dev/null || true',
        'COPY . .',
        `RUN ${SECRET} sh -c ${shq(`${WITH_ENV} ${pm.install} && ${pm.run('build')}`)}`,
        `RUN mkdir /site && sh -c ${shq(`${pick} echo "no index.html found in: ${outDirs.join(', ')}" >&2; exit 1`)}`,
        'FROM caddy:2.11.9-alpine',
        'COPY --from=build /site /srv',
        `RUN printf '%s\\n' ${STATIC_CADDYFILE.split('\n').map(shq).join(' ')} > /etc/caddy/Caddyfile`,
        'EXPOSE 80',
        '',
      ].join('\n'),
    );
    return {
      kind: 'static',
      dockerfile: df,
      containerPort: 80,
      summary: `static site (built with ${pm.name}, served by Caddy)`,
      framework: deps.vite ? 'vite' : deps.react ? 'react' : 'html',
    };
  }

  const root = outputDir || '.';
  if (existsSync(path.join(ctx, root, 'index.html'))) {
    await fs.writeFile(
      df,
      [
        '# syntax=docker/dockerfile:1',
        'FROM caddy:2.11.9-alpine',
        `COPY ${root === '.' ? '.' : root} /srv`,
        `RUN printf '%s\\n' ${STATIC_CADDYFILE.split('\n').map(shq).join(' ')} > /etc/caddy/Caddyfile`,
        'EXPOSE 80',
        '',
      ].join('\n'),
    );
    return {
      kind: 'static',
      dockerfile: df,
      containerPort: 80,
      summary: 'static site (served by Caddy)',
      framework: 'html',
    };
  }
  throw new AgentError(
    400,
    'could not detect how to build this repo: add a Dockerfile, a package.json with a "start" or "build" script, a composer.json, or an index.php or index.html',
  );
}
