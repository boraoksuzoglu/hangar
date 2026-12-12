// MCP skills: agent instructions served by Hangar, loaded by clients such as
// Claude Code (also in cloud sessions). They live as plain Markdown files in
// templates/skills/<name>/SKILL.md; edit them there.

import fs from 'node:fs';
import path from 'node:path';
import { SkillsExtension, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Ctx } from './tool.ts';
import { config } from '../config.ts';
import { log } from '../../../agent/src/log.ts';

const ROOT = path.join(config.templates, 'skills');

function readSkills(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name))
    for (const f of fs.readdirSync(path.join(ROOT, name)))
      out[`${name}/${f}`] = fs.readFileSync(path.join(ROOT, name, f), 'utf8');
  return out;
}

const files = readSkills();
export const BUILD_APP = files['hangar-build-app/SKILL.md'] ?? '';

let catalog: SkillsExtension | null = null;
const ready = SkillsExtension.load(memorySkillFiles(files))
  .then((c) => {
    catalog = c;
  })
  .catch((e) => log.error('skills', `mcp skills: ${(e as Error).message}`));

export async function skillsReady() {
  await ready;
}

// For tokens that can build apps (not read-only, not limited to one project).
export function attachSkills(mcp: McpServer, ctx: Ctx) {
  if (catalog && !ctx.readOnly && !ctx.projectSlug) catalog.attach(mcp);
}
