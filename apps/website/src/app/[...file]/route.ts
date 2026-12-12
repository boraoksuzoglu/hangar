import { docsLlms } from '@/lib/source';
import { SITE_URL } from '@/lib/site';
import { t } from '@/messages';

// The files for AI tools, written into the static export at build time:
// /llms.txt, /llms-full.txt and /docs/<slug>.md (see docsLlms). Nothing else
// matches: every other path is a page of its own or the 404 page.
export const dynamic = 'force-static';
export const dynamicParams = false;

type Props = { params: Promise<{ file: string[] }> };

// What llms.txt says before the index of the docs (https://llmstxt.org).
const INTRO = `# Hangar

> ${t.meta.description}

- Install Hangar with an AI agent: [Install with AI](${SITE_URL}/docs/install-with-ai.md). Steps for a coding agent working on a fresh server over SSH.
- Every page in one file: [llms-full.txt](${SITE_URL}/llms-full.txt)
- Each page below is the Markdown copy of ${SITE_URL}/docs/<page>/.
`;

export async function GET(_req: Request, { params }: Props) {
  const path = `/${(await params).file.join('/')}`;
  const res = await docsLlms.serve(path);
  if (!res) return new Response('Not found', { status: 404 });
  if (path !== '/llms.txt') return res;
  // Fumadocs' index starts with the site's name (replaced by the intro above)
  // and lists the sidebar's separators as bold items: sections here.
  const index = (await res.text()).replace(/^# .*\n+/, '').replace(/^- \*\*(.+)\*\*$/gm, '## $1\n');
  return new Response(`${INTRO}\n${index.trim()}\n`, { headers: res.headers });
}

export async function generateStaticParams() {
  return (await docsLlms.files()).map((f) => ({ file: f.slice(1).split('/') }));
}
