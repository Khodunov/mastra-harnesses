import { mkdir, mkdtemp, rm, writeFile, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { createWorkflow, createStep } from '@mastra/core/workflows';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { CodexSDKAgent, CodexAppServerAgent } from './index';

const base = { id: 'editor', description: 'Text editing' };

it.each([CodexAppServerAgent, CodexSDKAgent])(
  '%s exposes only selected metadata, uses logical paths and keeps credentials out of the catalog',
  async Adapter => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'skill-test-')));
    try {
      const dir = join(root, 'spell');
      await mkdir(dir);
      await writeFile(join(dir, 'SKILL.md'), '---\nname: spell\ndescription: "Check: spelling"\n---\nSample body');
      const config = {
        ...base,
        server: { env: { EXAMPLE: 'hidden-value' } },
        sdkOptions: { env: { EXAMPLE: 'hidden-value' } },
        threadOptions: { workingDirectory: root, cwd: root },
      };
      const plain = new Adapter(config);
      expect(await plain.listSkills()).toEqual([]);
      expect(await plain.getSkill(dir)).toBeNull();
      const editor = new Adapter({
        ...config,
        catalog: {
          skills: [dir],
          tools: ['command_execution'],
          mcpServers: ['dictionary'],
        },
      });
      const mastra = new Mastra({ agents: { editor }, logger: false });
      const agent = mastra.getAgent('editor');
      expect(await agent.listSkills()).toEqual([
        { name: 'spell', path: 'skills/spell', description: 'Check: spelling' },
      ]);
      expect((await agent.getSkill('skills/spell'))?.instructions).toEqual('Sample body');
      expect(await agent.getSkill('../spell')).toBeNull();
      const tools = await agent.listTools();
      expect(Object.keys(tools).sort()).toEqual(['command_execution', 'mcp__dictionary']);
      expect(JSON.stringify([tools, await agent.getSkill('spell')])).not.toContain('hidden-value');
      expect((await agent.getSkill('spell'))?.path).not.toContain(root);
      const discovered = new Adapter({ ...base, catalog: { skillsDirs: [root] } });
      expect(await discovered.listSkills()).toEqual(await editor.listSkills());
      const link = join(root, 'alias');
      await symlink(dir, link, 'junction');
      await expect(new Adapter({ ...base, catalog: { skills: [link] } }).listSkills()).rejects.toThrow('Unsafe');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([CodexAppServerAgent, CodexSDKAgent])('%s lists a registered workflow without executing it', async Adapter => {
  const schema = z.object({ text: z.string() });
  const flow = createWorkflow({ id: 'trim', inputSchema: schema, outputSchema: schema })
    .then(
      createStep({
        id: 'clean',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData }) => ({ text: inputData.text.trim() }),
      }),
    )
    .commit();
  const agent = new Adapter(base).attachWorkflows({ trim: flow });
  expect((await agent.listWorkflows()).trim).toBe(flow);
  expect(await agent.listTools()).toEqual({});
});
