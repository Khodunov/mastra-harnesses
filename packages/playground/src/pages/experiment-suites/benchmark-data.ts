import type { MastraClient } from '@mastra/client-js';

export type Attempt = {
  number: number;
  trial: string;
  prompt: string;
  metrics: Record<string, number>;
  files: { id: string; name: string; sha256: string; bytes: number }[];
  verdict?: 'pass' | 'fail';
  tests?: string;
  failure?: string;
  exception?: string;
  judges?: Record<string, number>;
  highlights?: Record<string, string>;
  superseded?: string[];
};
export type BenchmarkCell = { id: string; task: string; arm: string; attempts: Attempt[] };
export type BenchmarkSuite = {
  historical: true;
  benchmark: {
    name: string;
    backend: string;
    metrics: Record<string, string>;
    repeats: number;
    arms: { id: string; model: string; harness: string; variant: string }[];
    tasks: { id: string; title: string; group: string }[];
  };
  cases: Record<string, BenchmarkCell>;
};

export async function importBenchmark(
  client: MastraClient,
  id: string,
  suite: BenchmarkSuite,
  link: (suite: string, cell: string, file: string) => string,
) {
  const { benchmark: b, cases } = suite;
  const { id: datasetId } = await client.createDataset({
    name: b.name,
    metadata: { suite: id, backend: b.backend, repeats: b.repeats },
  });
  const items = new Map<string, string>();
  for (const task of b.tasks) {
    const item = await client.addDatasetItem({ datasetId, externalId: task.id, input: task });
    items.set(task.id, item.id);
  }
  const experiments = [];
  for (const arm of b.arms) {
    const { experimentId } = await client.createDatasetExperiment({
      datasetId,
      name: [b.name, arm.model, arm.variant].filter(Boolean).join(' / '),
    });
    for (const cell of Object.values(cases)) {
      if (cell.arm !== arm.id) continue;
      const itemId = items.get(cell.task);
      if (!itemId) throw new Error('Unknown task ' + cell.task);
      for (const { prompt, files, ...row } of cell.attempts) {
        const response = await client.submitExperimentResult({
          datasetId,
          experimentId,
          itemId,
          attempt: row.number - 1,
          input: { task: cell.task, prompt },
          output: { arm, ...row, files: files.map(file => ({ ...file, url: link(id, cell.id, file.id) })) },
          scores: Object.keys(b.metrics)
            .filter(key => Number.isFinite(row.metrics[key]))
            .map(key => ({
              scorerId: id + '-' + key,
              score: key === 'design' ? row.metrics[key] / 100 : row.metrics[key],
              reason: row.failure || undefined,
            })),
          error: row.exception ? { message: row.exception } : undefined,
        });
        if (response.scoreFailures?.length) throw new Error('Failed to store scores for ' + row.trial);
      }
    }
    await client.finalizeExperiment({ datasetId, experimentId });
    experiments.push({ datasetId, id: experimentId });
  }
  return experiments;
}
