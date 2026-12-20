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
import { Input } from '@mastra/playground-ui/components/Input';
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import { Table } from '@mastra/playground-ui/components/Table';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useIsMobile } from '@mastra/playground-ui/hooks/use-is-mobile';
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { BenchmarkSuite, BenchmarkCell, Attempt } from './benchmark-data';
import { Picker } from './controls';
import { artifactUrl } from './lab';

function mean(rows: Attempt[], metric: string) {
  const values = rows.map(r => r.metrics[metric]).filter(Number.isFinite);
  if (!values.length) return '—';
  const total = values.reduce((sum, n) => sum + n, 0);
  const value = total / values.length;
  if (metric === 'pass') return total + ' / ' + values.length;
  if (metric === 'seconds') return Math.round(value) + ' s';
  if (metric === 'cost') return '$' + value.toFixed(4);
  if (metric === 'tokens') return Math.round(value).toLocaleString();
  return value.toFixed(3);
}

export function BenchmarkMatrix({ id, suite, actions }: { id: string; suite: BenchmarkSuite; actions: ReactNode }) {
  const { benchmark: b, cases } = suite;
  const [metric, setMetric] = useState(Object.keys(b.metrics)[0]);
  const [selected, setSelected] = useState<BenchmarkCell>();
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState('*');
  const [arm, setArm] = useState(b.arms[0].id);
  const compact = useIsMobile();
  const columns = compact ? b.arms.filter(a => a.id === arm) : b.arms;
  const tasks = b.tasks.filter(
    t =>
      (group === '*' || t.group === group) &&
      [t.title, t.id].some(s => s.toLowerCase().includes(filter.trim().toLowerCase())),
  );
  const cells = Object.values(cases);
  const index = new Map(cells.map(c => [JSON.stringify([c.task, c.arm]), c]));
  const attempts = cells.flatMap(c => c.attempts);
  const errors = attempts.filter(r => r.exception).length;
  const metrics: Record<string, string> = { ...b.metrics, seconds: 'Seconds', tokens: 'Tokens', cost: 'Cost (USD)' };
  const current = b.arms.find(a => a.id === selected?.arm);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Metadata>
          <Metadata.Item>{b.backend}</Metadata.Item>
          <Metadata.Item>{b.tasks.length} tasks</Metadata.Item>
          <Metadata.Item>{b.arms.length} arms</Metadata.Item>
          <Metadata.Item>{attempts.length} attempts</Metadata.Item>
        </Metadata>
        {errors > 0 && <Badge variant="warning">{errors} execution errors</Badge>}
        {actions}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div>
          <Input
            aria-label="Search tasks"
            placeholder="Search tasks"
            value={filter}
            onChange={e => setFilter(e.target.value)}
          />
        </div>
        <div>
          <Picker
            label="Task group"
            options={{ '*': 'All groups', ...Object.fromEntries(b.tasks.map(t => [t.group, t.group])) }}
            value={group}
            change={setGroup}
          />
        </div>
        <div>
          <Picker label="Cell metric" options={metrics} value={metric} change={setMetric} />
        </div>
      </div>
      {compact && (
        <Picker
          label="Arm"
          options={Object.fromEntries(b.arms.map(a => [a.id, [a.model, a.variant].join(' ')]))}
          value={arm}
          change={setArm}
        />
      )}
      <Table variant="inset" columnDividers aria-label="Benchmark results">
        <Table.Header>
          <Table.Row>
            <Table.Head>Task</Table.Head>
            {columns.map(a => (
              <Table.Head key={a.id}>
                {compact ? (
                  'Result'
                ) : (
                  <div title={a.model}>
                    <Txt>{a.variant ? a.model.split('-')[0] : a.model}</Txt>
                    <Txt tone="muted">{a.variant || a.harness}</Txt>
                  </div>
                )}
              </Table.Head>
            ))}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          <Table.Row>
            <Table.Cell>
              <Txt>
                {metric === 'pass' ? 'Passed' : 'Mean'} ({tasks.length} tasks)
              </Txt>
            </Table.Cell>
            {columns.map(a => (
              <Table.Cell key={a.id}>
                <Badge variant="info">
                  {mean(
                    tasks.flatMap(t => index.get(JSON.stringify([t.id, a.id]))?.attempts ?? []),
                    metric,
                  )}
                </Badge>
              </Table.Cell>
            ))}
          </Table.Row>
          {tasks.map(t => (
            <Table.Row key={t.id}>
              <Table.Cell>
                <Txt wrap="anywhere">{t.title}</Txt>
              </Table.Cell>
              {columns.map(a => {
                const c = index.get(JSON.stringify([t.id, a.id]));
                return (
                  <Table.Cell key={a.id}>
                    {c && (
                      <Button
                        variant="ghost"
                        aria-label={[t.title, a.model, a.variant, mean(c.attempts, metric)].join(' ')}
                        onClick={() => setSelected(c)}
                      >
                        <Badge variant={c.attempts.some(r => r.exception) ? 'warning' : 'neutral'}>
                          {mean(c.attempts, metric)}
                        </Badge>
                      </Button>
                    )}
                  </Table.Cell>
                );
              })}
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {selected && (
        <Dialog
          open
          onOpenChange={v => {
            if (!v) setSelected(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{b.tasks.find(t => t.id === selected.task)?.title}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <Txt>
                {current?.model} {current?.variant} ({current?.harness})
              </Txt>
              {selected.attempts.map(row => (
                <div key={row.number} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Txt>Attempt {row.number}</Txt>
                    {row.verdict && (
                      <Badge variant={row.verdict === 'pass' ? 'success' : 'destructive'}>{row.verdict}</Badge>
                    )}
                    {row.exception && <Badge variant="warning">{row.exception}</Badge>}
                  </div>
                  <Txt tone="muted" wrap="anywhere">
                    {row.trial}
                  </Txt>
                  <div className="flex flex-wrap gap-2">
                    {Object.keys(row.metrics).map(k => (
                      <Badge key={k}>
                        {metrics[k] ?? k} {mean([row], k)}
                      </Badge>
                    ))}
                  </div>
                  {row.tests && <Txt wrap="anywhere">{row.tests}</Txt>}
                  {row.failure && <Txt wrap="pre">{row.failure}</Txt>}
                  {Object.entries(row.judges ?? {}).map(([judge, value]) => (
                    <Txt key={judge} wrap="anywhere">
                      {judge} ({value.toFixed(3)}) {row.highlights?.[judge]}
                    </Txt>
                  ))}
                  {row.superseded?.map(trial => (
                    <Txt key={trial} tone="muted" wrap="anywhere">
                      Superseded {trial}
                    </Txt>
                  ))}
                  <details>
                    <summary>
                      <Txt as="span">Prompt</Txt>
                    </summary>
                    <Txt wrap="pre">{row.prompt}</Txt>
                  </details>
                  <div className="flex flex-wrap gap-2">
                    {row.files.map(f => (
                      <Button key={f.id} render={<a href={artifactUrl(id, selected.id, f.id)} download={f.name} />}>
                        {f.name}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
            </DialogBody>
            <DialogFooter>
              <DialogCancel>Close</DialogCancel>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
