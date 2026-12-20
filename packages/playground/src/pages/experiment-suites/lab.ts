import type { MastraClient } from '@mastra/client-js';
import { importBenchmark } from './benchmark-data';
import type { BenchmarkSuite } from './benchmark-data';
import { comparePath } from '@/domains/experiments/hooks/use-experiments-comparison-selection';

export type Config = {
  name: string;
  docker?: boolean;
  image?: string;
  versions: string[];
  models: string[];
  model_ids: Record<string, string>;
  tasks: Record<string, string>;
  titles: Record<string, string>;
  followups: Record<string, string>;
  bundle: string;
  workers: number;
  instructions: string;
  common?: string;
  late_design?: string[];
};
export type Catalog = { runs: Record<string, string>; template: Config; dockerTemplate?: Config; bundles: string[] };
export type Cell = {
  state: 'running' | 'queued' | 'done' | 'failed';
  seconds?: number;
  agents?: number;
  files: string[];
  path?: string;
  source?: string;
  turn?: number;
  attempt?: number;
  error?: string;
  pilot?: boolean;
  isolation?: Record<string, { agent: string; installed: unknown[]; skills: string[]; expected: string[] }>;
};
export type Suite = { config: Config; workers: number | null; cases: Record<string, Cell>; historical?: boolean };

export function versionLabel(version: string) {
  return version === 'bare' ? 'No skills' : version;
}

export const workerOptions = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [String(i + 1), String(i + 1)]));
export const labUrl = 'http://127.0.0.1:8766';
export const runPath = (id: string) => '/runs/' + encodeURIComponent(id);
export function artifactUrl(id: string, key: string, file: string) {
  return labUrl + runPath(id) + '/' + encodeURIComponent(key) + '/' + encodeURIComponent(file);
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(labUrl + path, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    ...(body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(typeof value === 'string' ? value : 'Runner request failed');
  return value;
}

export function arms(config: Config) {
  return config.versions.flatMap(version =>
    config.models.map(model => ({
      id: version + '-' + model,
      version,
      model: config.model_ids[model] ?? model,
    })),
  );
}

// An explicit snapshot keeps the local runner independent of Studio credentials.
export async function saveResults(client: MastraClient, id: string, suite: Suite | BenchmarkSuite) {
  if ('benchmark' in suite) return resultsPath(await importBenchmark(client, id, suite, artifactUrl));
  const { config, cases } = suite;
  const { id: datasetId } = await client.createDataset({
    name: config.name,
    metadata: { suite: id, bundle: config.bundle, docker: config.docker, image: config.image },
  });
  const items = [];
  for (const [scenario, prompt] of Object.entries(config.tasks)) {
    const item = await client.addDatasetItem({
      datasetId,
      externalId: scenario,
      input: {
        scenario,
        prompt,
        revision: config.followups[scenario],
        instructions: config.instructions,
        common: config.common,
        designTurn: config.late_design?.includes(scenario) ? 2 : 1,
      },
    });
    items.push({ scenario, itemId: item.id });
  }
  const experiments = [];
  for (const arm of arms(config)) {
    const { experimentId } = await client.createDatasetExperiment({
      datasetId,
      name: config.name + ' / ' + arm.model + ' / ' + versionLabel(arm.version),
    });
    for (const { scenario, itemId } of items) {
      const key = arm.id + '-' + scenario;
      const cell = cases[key];
      await client.submitExperimentResult({
        datasetId,
        experimentId,
        itemId,
        output: {
          model: arm.model,
          version: arm.version,
          state: cell.state,
          seconds: cell.seconds,
          agents: cell.agents,
          pilot: cell.pilot,
          isolation: cell.isolation,
          artifacts: cell.files.map(file => artifactUrl(id, key, file)),
        },
        error: cell.state === 'failed' ? { message: cell.error || 'Generation failed' } : undefined,
      });
    }
    await client.finalizeExperiment({ datasetId, experimentId });
    experiments.push({ datasetId, id: experimentId });
  }
  return resultsPath(experiments);
}
function resultsPath(experiments: { datasetId: string; id: string }[]) {
  return experiments.length <= 10 && experiments.length > 1
    ? comparePath(experiments)
    : '/experiments/' + experiments[0].id;
}
