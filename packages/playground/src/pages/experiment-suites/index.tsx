import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Table } from '@mastra/playground-ui/components/Table';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useIsMobile } from '@mastra/playground-ui/hooks/use-is-mobile';
import { useMastraClient } from '@mastra/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { BenchmarkMatrix } from './benchmark';
import type { BenchmarkSuite } from './benchmark-data';
import { Launch, Picker } from './controls';
import { arms, artifactUrl, request, runPath, saveResults, versionLabel, workerOptions } from './lab';
import type { Catalog, Cell, Config, Suite } from './lab';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/experiment-suites')];
const tones = { queued: 'neutral', running: 'info', done: 'success', failed: 'destructive' } as const;
const labels = { queued: 'Queued', running: 'Running', done: 'Completed', failed: 'Failed' };
function duration(seconds: number) {
  return Math.floor(seconds / 60) + 'm ' + String(Math.floor(seconds % 60)).padStart(2, '0') + 's';
}

function Snapshot({ id, suite }: { id: string; suite: Suite | BenchmarkSuite }) {
  const client = useMastraClient();
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const save = useMutation({
    mutationFn: () => saveResults(client, id, suite),
    onSuccess: () => {
      setOpen(false);
      void cache.invalidateQueries({
        predicate: q => q.queryKey.some(key => typeof key === 'string' && /dataset|experiment/i.test(key)),
      });
    },
  });
  if (save.data) return <Button render={<Link to={save.data} />}>View results</Button>;
  return (
    <>
      <Button onClick={() => setOpen(true)}>Save to Mastra</Button>
      <Dialog
        open={open}
        onOpenChange={v => {
          if (!save.isPending) setOpen(v);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save suite results?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <Txt>
              Create a new dataset and {'benchmark' in suite ? suite.benchmark.arms.length : arms(suite.config).length}{' '}
              experiments on the connected Mastra server. This sends prompts, run metrics, errors and local file links.
              Files stay on this computer.
            </Txt>
            {save.error && (
              <Txt role="alert">
                {save.error.message} Check the dataset list for a partial import before starting another copy.
              </Txt>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogCancel disabled={save.isPending}>Cancel</DialogCancel>
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : 'Create snapshot'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function CaseDetails({ id, job, suite, close }: { id: string; job: string; suite: Suite; close: () => void }) {
  const [version, model, s] = job.split('-');
  const { config: c, cases } = suite;
  const x = cases[job];
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {c.titles[s]} ({c.model_ids[model]}, {versionLabel(version)})
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-wrap gap-2">
            <Badge variant={tones[x.state]} indicator="dot">
              {labels[x.state]}
            </Badge>
            {x.pilot && <Badge>Pilot</Badge>}
            {x.turn != null && <Badge>Turn {x.turn}</Badge>}
            {x.attempt != null && <Badge>Attempt {x.attempt + 1}</Badge>}
            {x.seconds != null && <Badge>{duration(x.seconds)}</Badge>}
            {x.agents != null && <Badge>{x.agents} subagents</Badge>}
          </div>
          {c.docker && (
            <details>
              <summary>
                <Txt as="span">Docker isolation</Txt>
              </summary>
              <Txt wrap="anywhere" tone="muted">
                {c.image}
              </Txt>
              {Object.entries(x.isolation ?? {}).map(([when, report]) => (
                <div key={when}>
                  <Txt>
                    {when === 'start' ? 'Before execution' : 'After execution'} ({report.agent})
                  </Txt>
                  <Txt>
                    {report.installed?.length ?? 'Unknown'} plugins and {report.skills.length} skills
                  </Txt>
                  {report.skills.map(path => (
                    <Txt key={path} wrap="anywhere" tone="muted">
                      {path}
                    </Txt>
                  ))}
                </div>
              ))}
            </details>
          )}
          {x.error && (
            <Txt role="alert" wrap="pre">
              {x.error}
            </Txt>
          )}
          <div className="flex flex-wrap gap-2">
            {x.files.map(file => (
              <Button key={file} render={<a href={artifactUrl(id, job, file)} download={job + '-' + file} />}>
                {file}
              </Button>
            ))}
          </div>
          <Txt tone="muted">
            {c.bundle} from turn {c.late_design?.includes(s) ? 2 : 1}
          </Txt>
          {x.pilot && (
            <Txt>The pilot used different delegation instructions. The prompt below is the batch template.</Txt>
          )}
          {c.instructions && (
            <details>
              <summary>
                <Txt>Shared instructions</Txt>
              </summary>
              <Txt>
                {c.instructions} {c.common}
              </Txt>
            </details>
          )}
          <Txt wrap="pre">{c.tasks[s]}</Txt>
          {c.followups[s] && (
            <>
              <Txt tone="muted">Revision</Txt>
              <Txt wrap="pre">{c.followups[s]}</Txt>
            </>
          )}
          <Txt wrap="anywhere" tone="muted">
            {x.path ?? x.source ?? job}
          </Txt>
        </DialogBody>
        <DialogFooter>
          <DialogCancel>Close</DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function metricText(cell: Cell, metric: string) {
  if (metric === 'agents') return cell.agents == null ? '—' : String(cell.agents);
  if (metric === 'files') return String(cell.files.length);
  if (metric === 'time' && cell.seconds != null) return duration(cell.seconds);
  return labels[cell.state];
}

function Matrix({
  id,
  suite,
  duplicate,
  refresh,
}: {
  id: string;
  suite: Suite;
  duplicate: (config: Config) => void;
  refresh: () => void;
}) {
  const [metric, setMetric] = useState('time');
  const [job, setJob] = useState('');
  const { config: c, cases, workers } = suite;
  const cells = Object.values(cases);
  const count = (state: Cell['state']) => cells.filter(x => x.state === state).length;
  const columns = arms(c);
  const compact = useIsMobile();
  const [arm, setArm] = useState(columns[0].id);
  const shown = compact ? columns.filter(column => column.id === arm) : columns;
  const limit = useMutation({
    mutationFn: (workers: number) => request<number>(runPath(id) + '/concurrency', { workers }),
    onSuccess: refresh,
  });
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Metadata>
          {c.docker && <Metadata.Item>Docker</Metadata.Item>}
          <Metadata.Item>{c.bundle}</Metadata.Item>
          <Metadata.Item>{Object.keys(c.tasks).length} scenarios</Metadata.Item>
          <Metadata.Item>{columns.length} arms</Metadata.Item>
          {cells.every(x => x.agents != null) && (
            <Metadata.Item>{cells.reduce((n, x) => n + (x.agents ?? 0), 0)} subagents</Metadata.Item>
          )}
        </Metadata>
        <div className="flex flex-wrap items-center gap-2">
          {!count('queued') && !count('running') && <Snapshot id={id} suite={suite} />}
          <Button onClick={() => duplicate(c)}>Duplicate & edit</Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(['done', 'running', 'queued', 'failed'] as const).map(s => (
          <Badge key={s} variant={tones[s]} indicator={s === 'running' && count(s) ? 'pulse' : 'dot'}>
            {count(s)} {labels[s].toLowerCase()}
          </Badge>
        ))}
        {workers != null && count('queued') > 0 && (
          <>
            <Txt tone="muted">Concurrency</Txt>
            <div>
              <Picker
                label="Concurrency"
                options={{ 0: 'Paused', ...workerOptions }}
                value={String(workers)}
                change={v => {
                  if (!limit.isPending) limit.mutate(Number(v));
                }}
              />
            </div>
            <Button disabled={limit.isPending} onClick={() => limit.mutate(workers ? 0 : c.workers)}>
              {workers ? 'Pause queue' : 'Resume queue'}
            </Button>
          </>
        )}
        <div className="ml-auto">
          <Picker
            label="Cell metric"
            value={metric}
            change={setMetric}
            options={{ time: 'Elapsed time', agents: 'Subagents', files: 'Artifacts', state: 'Status' }}
          />
        </div>
      </div>
      {compact && (
        <Picker
          label="Model and plugin version"
          value={arm}
          change={setArm}
          options={Object.fromEntries(columns.map(a => [a.id, a.model + ' (' + versionLabel(a.version) + ')']))}
        />
      )}
      {limit.error && <Txt role="alert">{limit.error.message}</Txt>}
      <Table variant="inset" columnDividers aria-label="Case matrix">
        <Table.Header>
          <Table.Row>
            <Table.Head>Scenario</Table.Head>
            {shown.map(a => (
              <Table.Head key={a.id}>{compact ? 'Result' : a.model + ' (' + versionLabel(a.version) + ')'}</Table.Head>
            ))}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {Object.entries(c.tasks).map(([s]) => (
            <Table.Row key={s}>
              <Table.Cell>
                <div className="flex items-center gap-2">
                  <Txt>{c.titles[s]}</Txt>
                  {c.followups[s] && <Badge>2 turns</Badge>}
                </div>
              </Table.Cell>
              {shown.map(a => {
                const key = a.id + '-' + s;
                const x = cases[key];
                return (
                  <Table.Cell key={key}>
                    <Button
                      variant="ghost"
                      aria-label={[
                        c.titles[s],
                        a.model,
                        versionLabel(a.version),
                        labels[x.state],
                        metricText(x, metric),
                      ].join(', ')}
                      onClick={() => setJob(key)}
                    >
                      <Badge variant={tones[x.state]} indicator="dot">
                        {metricText(x, metric)}
                      </Badge>
                      {!compact && metric === 'time' && x.agents != null && (
                        <Txt as="span" tone="muted">
                          {x.agents} subagents
                        </Txt>
                      )}
                    </Button>
                  </Table.Cell>
                );
              })}
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {job && <CaseDetails job={job} suite={suite} id={id} close={() => setJob('')} />}
    </div>
  );
}

function SuiteView({ id, duplicate }: { id: string; duplicate: (config: Config) => void }) {
  const query = useQuery({
    queryKey: ['lab', 'run', id],
    queryFn: ({ signal }) => request<Suite | BenchmarkSuite>(runPath(id), undefined, signal),
    retry: false,
    refetchInterval: q => (q.state.data?.historical ? false : 5000),
  });
  if (query.isPending) return <SkeletonText />;
  if (query.error && !query.data) return <Txt role="alert">{query.error.message}</Txt>;
  if (!query.data || !Object.keys(query.data.cases).length) return <Txt>No cases in this suite.</Txt>;
  if ('benchmark' in query.data)
    return <BenchmarkMatrix key={id} id={id} suite={query.data} actions={<Snapshot id={id} suite={query.data} />} />;
  return (
    <>
      {query.error && <Txt role="alert">Runner disconnected. Showing the last known state.</Txt>}
      <Matrix id={id} suite={query.data} refresh={() => void query.refetch()} duplicate={duplicate} />
    </>
  );
}

export default function SuitesPage() {
  const [params, setParams] = useSearchParams();
  const [editor, setEditor] = useState<{ source?: Config }>();
  const catalog = useQuery({
    queryKey: ['lab', 'catalog'],
    queryFn: ({ signal }) => request<Catalog>('/api', undefined, signal),
    retry: false,
    refetchInterval: 15000,
  });
  const data = catalog.data;
  const id = params.get('suite') ?? Object.keys(data?.runs ?? {})[0];
  function choose(suite: string) {
    setParams({ suite });
  }
  return (
    <PageLayout
      variant="page"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      headerActions={
        data && (
          <Button variant="primary" onClick={() => setEditor({})}>
            New suite
          </Button>
        )
      }
    >
      <h1 className="sr-only">Experiment Suites</h1>
      {catalog.isPending ? (
        <SkeletonText />
      ) : !data ? (
        <EmptyState
          variant="fill"
          titleSlot="Connect a local runner"
          descriptionSlot={
            <span className="flex flex-col gap-3">
              <span>Start the suite runner on 127.0.0.1:8766 with this environment variable</span>
              <code>LAB_STUDIO_ORIGIN={window.location.origin}</code>
              <Button onClick={() => void catalog.refetch()}>Reconnect</Button>
            </span>
          }
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-6">
          {catalog.error && <Txt role="alert">Unable to refresh the suite list.</Txt>}
          {Object.keys(data.runs).length === 0 ? (
            <Txt>No suites yet. Create a suite to launch your first cases.</Txt>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-full sm:w-auto">
                  <Picker label="Suite" options={data.runs} value={id} change={choose} />
                </div>
                <Txt tone="muted">{id}</Txt>
              </div>
              {Object.hasOwn(data.runs, id) ? (
                <SuiteView key={id} id={id} duplicate={config => setEditor({ source: config })} />
              ) : (
                <Txt>Suite unavailable. Select another suite or refresh the list.</Txt>
              )}
            </>
          )}
          {editor && (
            <Launch
              catalog={data}
              source={editor.source}
              close={() => setEditor(undefined)}
              started={next => {
                setEditor(undefined);
                choose(next);
                void catalog.refetch();
              }}
            />
          )}
        </div>
      )}
    </PageLayout>
  );
}
