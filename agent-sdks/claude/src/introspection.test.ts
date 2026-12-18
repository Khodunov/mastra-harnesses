import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorkflow } from '@mastra/core/workflows';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ClaudeSDKAgent } from './index';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

let root: string;

function writeSkill(dir: string, name: string, description: string) {
  const skillDir = join(dir, name);
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
  writeFileSync(join(skillDir, 'scripts', 'run.py'), '');
}

function createAgent(options: Partial<ConstructorParameters<typeof ClaudeSDKAgent>[0]> = {}) {
  return new ClaudeSDKAgent({ id: 'agent', description: 'test agent', ...options });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-introspection-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('ClaudeSDKAgent introspection', () => {
  it('lists skills from the project, local plugins and skillsDirs', async () => {
    writeSkill(join(root, 'project', '.claude', 'skills'), 'from-project', 'project skill');
    writeSkill(join(root, 'plugin', 'skills'), 'from-plugin', 'plugin skill');
    writeSkill(join(root, 'extra'), 'from-extra', 'extra skill');
    mkdirSync(join(root, 'extra', 'not-a-skill'));

    const agent = createAgent({
      skillsDirs: [join(root, 'extra'), join(root, 'missing')],
      sdkOptions: { cwd: join(root, 'project'), plugins: [{ type: 'local', path: join(root, 'plugin') }] },
    });

    const skills = await agent.listSkills();
    expect(skills.map(skill => skill.name).sort()).toEqual(['from-extra', 'from-plugin', 'from-project']);
    expect(skills.find(skill => skill.name === 'from-plugin')).toMatchObject({
      description: 'plugin skill',
      scripts: [join('scripts', 'run.py')],
    });
  });

  it('getSkill matches by name and by path', async () => {
    writeSkill(join(root, 'skills'), 'grading', 'grades');
    const agent = createAgent({ skillsDirs: [join(root, 'skills')] });

    expect((await agent.getSkill('grading'))?.instructions).toContain('# grading');
    expect((await agent.getSkill(join(root, 'skills', 'grading')))?.name).toBe('grading');
  });

  it('lists built-in tools minus disallowed ones, plus MCP servers', async () => {
    const agent = createAgent({
      sdkOptions: {
        disallowedTools: ['Bash', 'Write(/tmp/**)'],
        mcpServers: { mastra: { type: 'http', url: 'http://localhost:4111/mcp' } },
      },
    });

    const tools = await agent.listTools();
    expect(tools).toHaveProperty('Read');
    expect(tools).not.toHaveProperty('Bash');
    expect(tools).toHaveProperty('Write'); // only bare-name rules remove a tool
    expect(tools).toHaveProperty('mcp__mastra');
  });

  it('lists no built-in tools when everything is disallowed', async () => {
    const tools = await createAgent({ sdkOptions: { disallowedTools: ['*'] } }).listTools();
    expect(Object.keys(tools)).toEqual([]);
  });

  it('lists attached workflows', async () => {
    const workflow = createWorkflow({
      id: 'noop',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
    }).commit();
    const agent = createAgent();

    expect(agent.attachWorkflows({ noop: workflow })).toBe(agent);
    expect(Object.keys(await agent.listWorkflows())).toContain('noop');
  });
});
