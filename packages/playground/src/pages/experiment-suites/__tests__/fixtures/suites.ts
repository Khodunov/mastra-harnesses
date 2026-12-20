import type { Catalog, Suite } from '../../lab';
const template = {
  name: 'Trial',
  bundle: 'test.zip',
  tasks: { sample: 'Make a presentation' },
  followups: { sample: 'Revise it' },
  titles: { sample: 'Sample brief' },
  model_ids: { demo: 'example-model' },
  models: ['demo'],
  versions: ['v2'],
  instructions: '',
  workers: 1,
};
export const catalog: Catalog = { runs: { trial: 'Trial' }, bundles: ['test.zip'], template };
export const suite: Suite = {
  config: template,
  workers: 1,
  cases: { 'v2-demo-sample': { state: 'running', files: ['deck.pptx'], turn: 2, seconds: 62, agents: 2 } },
};
