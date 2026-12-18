import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Options as ClaudeQueryOptions } from '@anthropic-ai/claude-agent-sdk';
import type { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';

// The Claude loop owns skills, built-in tools and MCP connections, so Mastra
// sees none of them. The helpers below read that Claude-side configuration
// for display (Studio, listSkills/listTools). Nothing here executes anything.

export type ClaudeSkillMeta = Awaited<ReturnType<Agent['listSkills']>>[number];
export type ClaudeSkill = NonNullable<Awaited<ReturnType<Agent['getSkill']>>>;
export type ClaudeToolsMap = Awaited<ReturnType<Agent['listTools']>>;

// Claude Code's built-in tool surface. These run inside the Claude agent loop.
const CLAUDE_BUILTIN_TOOLS: Record<string, string> = {
  Task: 'Spawn subagents for parallel or isolated work',
  Bash: 'Run shell commands in the agent workspace',
  Glob: 'Find files by name pattern',
  Grep: 'Search file contents',
  Read: 'Read files (text, images, notebooks)',
  Edit: 'Make targeted edits to files',
  Write: 'Create or overwrite files',
  NotebookEdit: 'Edit Jupyter notebook cells',
  WebFetch: 'Fetch and read a URL',
  WebSearch: 'Search the web',
  TodoWrite: 'Track task progress',
  Skill: 'Load a skill',
};

/**
 * Directories the agent's skills are loaded from: the explicit `skillsDirs`,
 * the project's `.claude/skills` under `sdkOptions.cwd`, and `skills/` of each
 * local plugin in `sdkOptions.plugins`.
 */
export function resolveSkillsDirs(sdkOptions: ClaudeQueryOptions | undefined, skillsDirs: string[] = []): string[] {
  const dirs = [...skillsDirs];
  if (sdkOptions?.cwd) dirs.push(join(sdkOptions.cwd, '.claude', 'skills'));
  for (const plugin of sdkOptions?.plugins ?? []) {
    if (plugin.type === 'local') dirs.push(join(plugin.path, 'skills'));
  }
  return [...new Set(dirs.map(dir => resolve(dir)))];
}

function readSkill(skillDir: string, fallbackName: string): ClaudeSkill | null {
  const skillFile = join(skillDir, 'SKILL.md');
  if (!existsSync(skillFile)) return null;

  const raw = readFileSync(skillFile, 'utf8');
  const frontmatterMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const frontmatter = frontmatterMatch?.[1];
  const field = (name: string) => frontmatter?.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1]?.trim();
  const listFiles = (sub: string) => {
    const path = join(skillDir, sub);
    return existsSync(path) ? readdirSync(path).map(file => join(sub, file)) : [];
  };

  return {
    name: field('name') ?? fallbackName,
    description: field('description') ?? '',
    instructions: frontmatterMatch ? raw.slice(frontmatterMatch[0].length) : raw,
    path: skillDir,
    source: { type: 'local', projectPath: skillDir },
    references: listFiles('references'),
    scripts: listFiles('scripts'),
    assets: listFiles('assets'),
  } as ClaudeSkill;
}

/** Reads every `<dir>/<skill>/SKILL.md` package under `dirs`. Missing dirs are skipped. */
export function readSkills(dirs: string[]): ClaudeSkill[] {
  const skills: ClaudeSkill[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skill = readSkill(join(dir, entry.name), entry.name);
      if (skill) skills.push(skill);
    }
  }
  return skills;
}

/**
 * Display entries for the tools the Claude loop has: built-ins minus bare-name
 * `disallowedTools` rules, plus one entry per Claude-side MCP server.
 */
export function describeClaudeTools(sdkOptions: ClaudeQueryOptions | undefined): ClaudeToolsMap {
  const denied = new Set((sdkOptions?.disallowedTools ?? []).filter(rule => !rule.includes('(')));
  const tools: ClaudeToolsMap = {};
  if (!denied.has('*')) {
    for (const [name, description] of Object.entries(CLAUDE_BUILTIN_TOOLS)) {
      if (denied.has(name)) continue;
      tools[name] = createTool({
        id: name,
        description: `${description}. Claude-native tool; runs inside the Claude agent loop.`,
      }) as ClaudeToolsMap[string];
    }
  }
  for (const server of Object.keys(sdkOptions?.mcpServers ?? {})) {
    tools[`mcp__${server}`] = createTool({
      id: `mcp__${server}`,
      description: `Tools from the "${server}" MCP server (Claude-native MCP connection).`,
    }) as ClaudeToolsMap[string];
  }
  return tools;
}
