import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { parse } from 'yaml';

type Skill = NonNullable<Awaited<ReturnType<Agent['getSkill']>>>;
type Tools = Awaited<ReturnType<Agent['listTools']>>;
const builtins = {
  command_execution: 'Run commands in the Codex sandbox',
  file_change: 'Apply changes to files',
  web_search: 'Search the web',
  todo_list: 'Track progress on a task',
};

export interface CodexCatalog {
  /** Only explicitly selected packages are visible. Each path points to one skill directory. */
  skills?: string[];
  tools?: (keyof typeof builtins)[];
  mcpServers?: string[];
}

export function describeTools(catalog: CodexCatalog): Tools {
  const tools: Tools = {};
  const add = (id: string, description: string) => {
    tools[id] = createTool({ id, description }) as Tools[string];
  };
  for (const id of catalog.tools ?? []) {
    if (Object.hasOwn(builtins, id)) add(id, builtins[id]);
  }
  for (const server of catalog.mcpServers ?? []) {
    if (!/^[\w.-]+$/.test(server)) throw new Error('Invalid MCP display name');
    add('mcp__' + server, 'Codex MCP server ' + server);
  }
  return tools;
}

export async function readSkills(dirs: string[]): Promise<Skill[]> {
  const skills = new Map<string, Skill>();
  for (const dir of dirs) {
    const path = resolve(dir);
    const file = join(path, 'SKILL.md');
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 || (await realpath(file)) !== file) {
      throw new Error('Unsafe or oversized skill file');
    }
    const raw = await readFile(file, 'utf8');
    const header = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!header) throw new Error('Missing skill frontmatter');
    const meta = parse(header[1]!, { schema: 'core', maxAliasCount: 0 });
    if (
      typeof meta?.name !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(meta.name) ||
      typeof meta.description !== 'string' ||
      skills.has(meta.name)
    ) {
      throw new Error('Invalid or duplicate skill metadata');
    }
    const key = 'skills/' + meta.name;
    skills.set(meta.name, {
      name: meta.name,
      path: key,
      description: meta.description,
      instructions: raw.slice(header[0].length),
      source: { type: 'local', projectPath: key },
      references: [],
      scripts: [],
      assets: [],
    });
  }
  return [...skills.values()];
}
