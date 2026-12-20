import { fireEvent, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import SuitesPage from '../index';
import { catalog, suite } from './fixtures/suites';
import { buildDataset, buildDatasetItem } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const root = 'http://127.0.0.1:8766';
function renderPage() {
  renderWithProviders(<SuitesPage />, { router: { initialEntries: ['/experiment-suites'] } });
}

describe('Experiment suites', () => {
  describe('when a benchmark includes repeated trials', () => {
    it('keeps verdicts independent of execution errors in native results', async () => {
      const base = TEST_BASE_URL + '/api/datasets';
      const results: unknown[] = [];
      const trial = { files: [], prompt: 'Test', trial: 't1', number: 1, metrics: { pass: 0 }, verdict: 'fail' };
      const benchmark = {
        name: 'Trial',
        backend: 'Harbor',
        arms: [{ id: 'a-b', model: 'Model', variant: 'Control', harness: 'agent' }],
        tasks: [{ id: 't-x', title: 'Brief', group: 'doc' }],
        metrics: { pass: 'Pass rate' },
        repeats: 2,
      };
      server.use(
        http.get(root + '/api', () => HttpResponse.json(catalog)),
        http.get(root + '/runs/trial', () =>
          HttpResponse.json({
            historical: true,
            benchmark,
            cases: {
              one: {
                id: 'one',
                task: 't-x',
                arm: 'a-b',
                attempts: [
                  trial,
                  { ...trial, trial: 't2', number: 2, metrics: { pass: 1 }, verdict: 'pass', exception: 'Timeout' },
                ],
              },
            },
          }),
        ),
        http.post(base, () => HttpResponse.json(buildDataset())),
        http.post(base + '/dataset-1/items', () => HttpResponse.json(buildDatasetItem())),
        http.post(base + '/dataset-1/experiments', () =>
          HttpResponse.json({ experimentId: 'exp-1', status: 'running', totalItems: 1, datasetVersion: 1 }),
        ),
        http.post(base + '/dataset-1/experiments/exp-1/results', async ({ request }) => {
          results.push(await request.json());
          return HttpResponse.json({ scoreFailures: [] });
        }),
        http.post(base + '/dataset-1/experiments/exp-1/finalize', () => HttpResponse.json({ status: 'completed' })),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /Brief Model Control 1 \/ 2/ }));
      expect(await screen.findByText('Attempt 2')).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
      fireEvent.click(await screen.findByRole('button', { name: 'Save to Mastra' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Create snapshot' }));
      await screen.findByRole('link', { name: 'View results' });
      expect(results).toMatchObject([
        { attempt: 0, scores: [{ score: 0 }] },
        { attempt: 1, error: { message: 'Timeout' }, scores: [{ score: 1 }] },
      ]);
      expect(results[0]).not.toHaveProperty('error');
    });
  });
  describe('when an operator chooses Docker with no skills', () => {
    it('sends a single isolated control without the original plugin version', async () => {
      let payload: unknown;
      server.use(
        http.get(root + '/api', () =>
          HttpResponse.json({
            ...catalog,
            dockerTemplate: { ...catalog.template, docker: true, instructions: 'Neutral' },
          }),
        ),
        http.get(root + '/runs/trial', () => HttpResponse.json(suite)),
        http.post(root + '/runs', async ({ request }) => {
          payload = await request.json();
          return HttpResponse.json('trial', { status: 201 });
        }),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Duplicate & edit' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: 'Isolate cases in Docker' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'No skills' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'v2' }));
      fireEvent.click(screen.getByRole('button', { name: 'Launch suite' }));
      await screen.findByRole('button', { name: 'Duplicate & edit' });
      expect(payload).toMatchObject({ docker: true, versions: ['bare'], instructions: 'Neutral' });
    });
  });
  describe('when an operator duplicates a two-turn suite', () => {
    it('sends the edited name and both prompts to the runner', async () => {
      let payload: unknown;
      server.use(
        http.get(root + '/api', () => HttpResponse.json(catalog)),
        http.get(root + '/runs/trial', () => HttpResponse.json(suite)),
        http.post(root + '/runs', async ({ request }) => {
          payload = await request.json();
          return HttpResponse.json('trial', { status: 201 });
        }),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Duplicate & edit' }));
      fireEvent.change(await screen.findByDisplayValue('Trial copy'), { target: { value: 'Second pass' } });
      fireEvent.click(screen.getByRole('button', { name: 'Launch suite' }));
      await screen.findByRole('button', { name: 'Duplicate & edit' });
      expect(payload).toMatchObject({
        name: 'Second pass',
        tasks: suite.config.tasks,
        followups: suite.config.followups,
      });
    });
  });
  describe('when the queue contains waiting cases', () => {
    it('pauses future dispatch without stopping a running case', async () => {
      let workers = 1;
      server.use(
        http.get(root + '/api', () => HttpResponse.json(catalog)),
        http.get(root + '/runs/trial', () =>
          HttpResponse.json({
            ...suite,
            workers,
            cases: { ...suite.cases, 'v1-demo-sample': { state: 'queued', files: [] } },
            config: { ...suite.config, versions: ['v1', 'v2'] },
          }),
        ),
        http.post(root + '/runs/trial/concurrency', async ({ request }) => {
          const body = await request.json();
          if (JSON.stringify(body) === '{"workers":0}') workers = 0;
          return HttpResponse.json(workers);
        }),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Pause queue' }));
      expect(await screen.findByRole('button', { name: 'Resume queue' })).toBeTruthy();
    });
  });
  describe('when two columns have finished', () => {
    it('saves one result per column and opens their native comparison', async () => {
      const base = TEST_BASE_URL + '/api/datasets';
      const results: unknown[] = [];
      let created = 0;
      const cell = { state: 'done', files: ['deck.pptx', 'deck-v2.pptx'] };
      server.use(
        http.get(root + '/api', () => HttpResponse.json(catalog)),
        http.get(root + '/runs/trial', () =>
          HttpResponse.json({
            ...suite,
            config: { ...suite.config, versions: ['v1', 'v2'] },
            cases: { 'v1-demo-sample': cell, 'v2-demo-sample': cell },
          }),
        ),
        http.post(base, () => HttpResponse.json(buildDataset())),
        http.post(base + '/dataset-1/items', () => HttpResponse.json(buildDatasetItem())),
        http.post(base + '/dataset-1/experiments', () =>
          HttpResponse.json({ experimentId: 'exp-' + ++created, status: 'running', totalItems: 1, datasetVersion: 1 }),
        ),
        http.post(base + '/dataset-1/experiments/:id/results', async ({ request }) => {
          results.push(await request.json());
          return HttpResponse.json({ scoreFailures: [] });
        }),
        http.post(base + '/dataset-1/experiments/:id/finalize', () => HttpResponse.json({ status: 'completed' })),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Save to Mastra' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Create snapshot' }));
      const link = await screen.findByRole('link', { name: 'View results' });
      expect([results.length, link.getAttribute('href')]).toEqual([
        2,
        '/experiments/compare?dataset=dataset-1&baseline=exp-1&contender=exp-2',
      ]);
    });
  });
  describe('when a revision is in progress', () => {
    it('opens the cell with its first artifact available', async () => {
      server.use(
        http.get(root + '/api', () => HttpResponse.json(catalog)),
        http.get(root + '/runs/trial', () => HttpResponse.json(suite)),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /Sample brief.*example-model.*v2/i }));
      expect((await screen.findByRole('link', { name: 'deck.pptx' })).getAttribute('href')).toBe(
        root + '/runs/trial/v2-demo-sample/deck.pptx',
      );
    });
  });
  describe('when the runner is offline', () => {
    it('shows connection instructions', async () => {
      server.use(http.get(root + '/api', () => HttpResponse.error()));
      renderPage();
      expect(await screen.findByText(/connect a local runner/i)).toBeTruthy();
    });
  });
});
