import { Button } from '@mastra/playground-ui/components/Button';
import { Checkbox } from '@mastra/playground-ui/components/Checkbox';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { request, versionLabel, workerOptions } from './lab';
import type { Catalog, Config } from './lab';

export function Picker({
  label,
  value,
  options,
  change,
}: {
  label: string;
  value: string;
  options: Record<string, string>;
  change: (value: string) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={v => {
        if (v !== null) change(v);
      }}
    >
      <SelectTrigger aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(options).map(([v, name]) => (
          <SelectItem key={v} value={v}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Choices({
  title,
  options,
  selected,
  change,
}: {
  title: string;
  options: Record<string, string>;
  selected: string[];
  change: (next: string[]) => void;
}) {
  return (
    <fieldset className="flex flex-wrap gap-3">
      <legend className="mb-2">
        <Txt>{title}</Txt>
      </legend>
      {Object.entries(options).map(([key, label]) => (
        <label key={key} className="flex items-center gap-2">
          <Checkbox
            checked={selected.includes(key)}
            onCheckedChange={on => change(on ? [...selected, key] : selected.filter(s => s !== key))}
          />
          <Txt>{label}</Txt>
        </label>
      ))}
    </fieldset>
  );
}

export function Launch({
  catalog,
  source,
  close,
  started,
}: {
  catalog: Catalog;
  source?: Config;
  close: () => void;
  started: (id: string) => void;
}) {
  const t = catalog.template;
  const instructions = source?.instructions ?? t.instructions;
  const [draft, setDraft] = useState({
    ...t,
    ...source,
    name: source ? source.name + ' copy' : '',
    instructions:
      t.common && instructions.endsWith(t.common) ? instructions.slice(0, -t.common.length).trimEnd() : instructions,
  });
  const template = draft.docker && catalog.dockerTemplate ? catalog.dockerTemplate : t;
  function switchDocker(docker: boolean) {
    const next = docker && catalog.dockerTemplate ? catalog.dockerTemplate : t;
    const update = (field: 'tasks' | 'followups') =>
      Object.fromEntries(
        Object.entries(draft[field]).map(([s, text]) => [s, text === template[field][s] ? next[field][s] : text]),
      );
    setDraft({
      ...draft,
      docker,
      versions: draft.versions.filter(v => docker || v !== 'bare'),
      instructions: draft.instructions === template.instructions ? next.instructions : draft.instructions,
      tasks: update('tasks'),
      followups: update('followups'),
    });
  }
  const [selected, setSelected] = useState(Object.keys(draft.tasks));
  const tasks = Object.fromEntries(selected.map(s => [s, draft.tasks[s] ?? template.tasks[s]]));
  const followups = Object.fromEntries(
    selected.filter(s => t.followups[s]).map(s => [s, draft.followups[s] ?? template.followups[s]]),
  );
  const count = draft.models.length * draft.versions.length;
  const launch = useMutation({
    mutationFn: () => request<string>('/runs', { ...draft, tasks, followups }),
    onSuccess: started,
  });
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !launch.isPending) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{source ? 'Duplicate & edit' : 'New suite'}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Field>
            <FieldLabel>Name</FieldLabel>
            <Input value={draft.name} maxLength={90} onChange={e => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Choices
            title="Models"
            options={Object.fromEntries(t.models.map(m => [m, t.model_ids[m]]))}
            selected={draft.models}
            change={models => setDraft({ ...draft, models })}
          />
          {catalog.dockerTemplate && (
            <label className="flex items-center gap-2">
              <Checkbox checked={draft.docker ?? false} onCheckedChange={on => switchDocker(on === true)} />
              <Txt as="span">Isolate cases in Docker</Txt>
            </label>
          )}
          {draft.docker && (
            <Txt tone="muted">
              Each case gets a fresh profile and only its selected presentation skills. Select No skills alone for a
              control or alongside versions to compare.
            </Txt>
          )}
          <Choices
            title="Plugin versions"
            options={Object.fromEntries(
              (draft.docker ? [...t.versions, 'bare'] : t.versions).map(v => [v, versionLabel(v)]),
            )}
            selected={draft.versions}
            change={versions => setDraft({ ...draft, versions })}
          />
          <Field>
            <FieldLabel>Design bundle</FieldLabel>
            <Picker
              label="Design bundle"
              value={draft.bundle}
              options={Object.fromEntries(catalog.bundles.map(b => [b, b]))}
              change={bundle => setDraft({ ...draft, bundle })}
            />
          </Field>
          <Field>
            <FieldLabel>Concurrent cases</FieldLabel>
            <Picker
              label="Concurrent cases"
              value={String(draft.workers)}
              options={workerOptions}
              change={v => setDraft({ ...draft, workers: Number(v) })}
            />
          </Field>
          <Choices
            title="Scenarios"
            options={Object.fromEntries(Object.keys(t.tasks).map(s => [s, t.titles[s]]))}
            selected={selected}
            change={setSelected}
          />
          <Field>
            <FieldLabel>Shared instructions</FieldLabel>
            <Textarea
              rows={3}
              value={draft.instructions}
              onChange={e => setDraft({ ...draft, instructions: e.target.value })}
            />
          </Field>
          <Txt tone="muted">{template.common}</Txt>
          {selected.map(s => (
            <details key={s}>
              <summary>
                <Txt>
                  {t.titles[s]}
                  {t.followups[s] ? ' (2 turns)' : ''}
                </Txt>
              </summary>
              <Field>
                <FieldLabel>Prompt</FieldLabel>
                <Textarea
                  rows={6}
                  value={tasks[s]}
                  onChange={e => setDraft({ ...draft, tasks: { ...draft.tasks, [s]: e.target.value } })}
                />
              </Field>
              {t.followups[s] && (
                <Field>
                  <FieldLabel>Revision</FieldLabel>
                  <Textarea
                    rows={4}
                    value={followups[s]}
                    onChange={e => setDraft({ ...draft, followups: { ...draft.followups, [s]: e.target.value } })}
                  />
                </Field>
              )}
            </details>
          ))}
          <Txt>
            {count * selected.length} cases with {count * (selected.length + Object.keys(followups).length)} planned
            turns
          </Txt>
          {launch.error && <Txt role="alert">{launch.error.message}</Txt>}
        </DialogBody>
        <DialogFooter>
          <DialogCancel disabled={launch.isPending}>Cancel</DialogCancel>
          <Button
            variant="primary"
            disabled={
              (draft.docker && !catalog.dockerTemplate) ||
              !draft.name.trim() ||
              !count ||
              !selected.length ||
              launch.isPending ||
              !catalog.bundles.includes(draft.bundle)
            }
            onClick={() => launch.mutate()}
          >
            Launch suite
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
