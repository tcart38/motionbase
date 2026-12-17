import React, { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { catalog } from '@/api/client.js'
import { Selection, select } from './Report.jsx'

const grid = 'grid gap-3 sm:grid-cols-2 md:grid-cols-3'
const strata = { duration: 'Duration', aspect: 'Aspect ratio', source: 'Source', category: 'Existing categories' }

function NumberField({ label, name, min = 0, ...props }) {
  return (
    <label className="grid gap-1">
      {label}
      <Input type="number" name={name} min={min} {...props} />
    </label>
  )
}

function Check({ children, ...props }) {
  return (
    <label className="flex items-center gap-2">
      <input className="size-4 shrink-0 accent-primary" type="checkbox" {...props} />
      {children}
    </label>
  )
}

function readOptions(data, scope, filters, categories) {
  const num = (k) => (data.get(k) ? Number(data.get(k)) : undefined)
  const ids = (k) =>
    (data.get(k) || '')
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number)
  const thresholds = {}
  for (const c of categories) {
    const pct = num('threshold-' + c.id)
    if (pct != null) thresholds[c.id] = pct / 100
  }
  return {
    name: data.get('name'),
    scope,
    folder: num('folder'),
    file_ids: scope === 'ids' ? ids('file_ids') : undefined,
    filters: scope === 'filtered' ? filters : undefined,
    exclude_ids: ids('exclude_ids'),
    limit: num('limit'),
    seed: data.get('seed')?.trim() || undefined,
    stratify: data.getAll('stratify'),
    min_duration: num('min_duration'),
    max_duration: num('max_duration'),
    max_bytes: data.get('max_mb') ? Math.round(num('max_mb') * 1e6) : undefined,
    since_run: num('since_run'),
    exclude_completed: data.has('exclude_completed'),
    missing_description: data.has('missing_description'),
    missing_moments: data.has('missing_moments'),
    generate_moments: data.has('generate_moments'),
    require_coverage: data.has('require_coverage'),
    min_confidence: num('confidence') / 100,
    failure_limit: num('failures'),
    tag_limit: num('tags'),
    unit_cost: num('unit_cost'),
    cost_budget: num('cost_budget'),
    token_budget: num('token_budget'),
    quality: {
      thresholds,
      approve_new: data.has('approve_new'),
      require_attribution: data.has('require_attribution'),
      min_tags: num('min_tags'),
      max_tags: num('max_tags'),
      min_description: num('min_description'),
      min_evidence: num('min_evidence'),
      checkpoint_interval: num('checkpoint_interval'),
    },
  }
}

export default function NewRun({ initial, data, send, busy, close }) {
  const [scope, setScope] = useState(initial?.scope || 'all')
  const [sample, setSample] = useState(initial ? 'ordered' : 'stratified')
  const preview = useMutation({ mutationFn: (body) => catalog('/preview', body) })
  const submit = (event) => {
    event.preventDefault()
    if (busy || preview.isPending) return
    if (preview.data) {
      if (preview.data.selected_ids.length)
        send('', { ...preview.variables, selection_hash: preview.data.selection_hash })
    } else {
      preview.mutate(readOptions(new FormData(event.currentTarget), scope, initial?.filters, data.categories))
    }
  }
  return (
    <form
      className="space-y-4 rounded-lg border p-4"
      onSubmit={submit}
      onChange={() => {
        if (preview.data || preview.error) preview.reset()
      }}
    >
      <h2 className="text-sm font-semibold">New cataloging run</h2>
      <fieldset className="space-y-4" disabled={busy || preview.isPending}>
        <div className={grid}>
          <label className="grid gap-1">
            Run name
            <Input required maxLength={120} name="name" defaultValue={initial ? 'Library selection' : 'Video pilot'} />
          </label>
          <label className="grid gap-1">
            Videos
            <select className={select} value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="all">All videos</option>
              <option value="untagged">Untagged only</option>
              <option value="folder">Folder and subfolders</option>
              <option value="ids">Specific video IDs</option>
              {initial?.filters && <option value="filtered">Filtered Library</option>}
            </select>
          </label>
          <NumberField label="Limit" name="limit" min={1} defaultValue={initial ? '' : 20} placeholder="All matches" />
          {scope === 'folder' && (
            <select aria-label="Folder" className={select} name="folder" required defaultValue="">
              <option value="" disabled>
                Choose folder
              </option>
              {data.folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.path}
                </option>
              ))}
            </select>
          )}
          {scope === 'ids' && (
            <label className="col-span-full grid gap-1">
              Video IDs, separated by commas or spaces
              <Input
                name="file_ids"
                required
                pattern="[0-9,\s]+"
                defaultValue={initial?.file_ids?.join(', ')}
                placeholder="14, 21, 35"
              />
              <span className="text-muted-foreground">
                Each ID selects one clip, including a group’s visible cover clip.
              </span>
            </label>
          )}
          {scope === 'filtered' && (
            <p className="col-span-full break-words text-muted-foreground">
              Includes every matching clip in groups and on later pages.{' '}
              {Object.entries(initial.filters)
                .filter(([, v]) => v)
                .map(([k, v]) => k + ' = ' + v)
                .join(' · ')}
            </p>
          )}
          <label className="grid gap-1">
            Sampling
            <select className={select} value={sample} onChange={(e) => setSample(e.target.value)}>
              <option value="ordered">Ascending ID</option>
              <option value="random">Random</option>
              <option value="stratified">Stratified random</option>
            </select>
          </label>
          {sample !== 'ordered' && (
            <label className="grid gap-1">
              Seed for repeatable sampling
              <Input name="seed" defaultValue="pilot-20" required maxLength={80} pattern=".*\S.*" />
            </label>
          )}
          {sample === 'stratified' && (
            <div className="col-span-full flex flex-wrap gap-x-5 gap-y-2">
              {Object.entries(strata).map(([key, label]) => (
                <Check key={key} name="stratify" value={key} defaultChecked>
                  {label}
                </Check>
              ))}
            </div>
          )}
        </div>
        <div className="grid gap-2 border-t pt-4">
          <Check name="exclude_completed" defaultChecked>
            Skip previously analyzed media revisions, including clips awaiting review
          </Check>
          <Check name="generate_moments" defaultChecked={data.moments_enabled} disabled={!data.moments_enabled}>
            Propose Moments for human review {!data.moments_enabled && '(enable Moments in Settings first)'}
          </Check>
          <Check name="require_coverage" defaultChecked>
            Require a coverage record, including any gaps
          </Check>
        </div>
        <details>
          <summary className="cursor-pointer font-medium">Additional filters</summary>
          <div className={grid + ' mt-3'}>
            <NumberField label="Shortest (seconds)" name="min_duration" step="any" />
            <NumberField label="Longest (seconds)" name="max_duration" step="any" />
            <NumberField label="Max file size (MB)" name="max_mb" step="any" min={0.000001} />
            <label className="grid gap-1">
              Exclude IDs
              <Input name="exclude_ids" pattern="[0-9,\s]+" placeholder="8, 24" />
            </label>
            <label className="grid gap-1 sm:col-span-2">
              New or replaced since this whole-library snapshot
              <select className={select} name="since_run">
                <option value="">Any time</option>
                {data.runs
                  .filter((r) => r.has_baseline)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      #{r.id} · {r.name}
                    </option>
                  ))}
              </select>
              <span className="text-muted-foreground">
                Excludes every unchanged clip, even outside that run. Leave blank to finish a pilot’s remaining clips.
              </span>
            </label>
            <Check name="missing_description">Missing AI description</Check>
            <Check name="missing_moments">Missing Moment analysis</Check>
          </div>
        </details>
        <details>
          <summary className="cursor-pointer font-medium">Review rules and quality checkpoints</summary>
          <div className="mt-3 grid gap-2">
            <Check name="approve_new" defaultChecked>
              Require approval for all new tag names
            </Check>
            <Check name="require_attribution" defaultChecked>
              Require evidence for brand, creator and software tags
            </Check>
            <div className={grid + ' mt-1'}>
              <NumberField label="Min. confidence (%)" name="confidence" required max={100} defaultValue={80} />
              <NumberField
                label="Pause after failures in a row"
                name="failures"
                required
                min={1}
                max={10000}
                defaultValue={3}
              />
              <NumberField label="New names per pause" name="tags" required min={1} max={10000} defaultValue={20} />
              <NumberField
                label="Pause every N videos"
                name="checkpoint_interval"
                min={1}
                max={10000}
                placeholder="Optional"
              />
              <NumberField label="Flag fewer tags than" name="min_tags" max={60} defaultValue={2} />
              <NumberField label="Flag more tags than" name="max_tags" min={1} max={60} defaultValue={18} />
              <NumberField label="Min. description characters" name="min_description" max={2000} defaultValue={50} />
              <NumberField label="Min. evidence characters" name="min_evidence" max={2000} defaultValue={40} />
            </div>
            <details>
              <summary className="cursor-pointer">Override confidence by category (%)</summary>
              <div className={grid + ' mt-3'}>
                {data.categories.map((c) => (
                  <NumberField
                    key={c.id}
                    label={c.name}
                    name={'threshold-' + c.id}
                    max={100}
                    placeholder="Use run threshold"
                  />
                ))}
              </div>
            </details>
          </div>
        </details>
        <details>
          <summary className="cursor-pointer font-medium">Cost and budget checkpoints</summary>
          <div className={grid + ' mt-3'}>
            <NumberField label="Estimated USD per video" name="unit_cost" step="any" placeholder="Optional" />
            <NumberField label="Run budget (USD)" name="cost_budget" step="any" min={0.000001} placeholder="Optional" />
            <NumberField label="Run budget (tokens)" name="token_budget" min={1} placeholder="Optional" />
          </div>
          <p className="mt-2 text-muted-foreground">
            With a Codex subscription, use a token budget. Dollar costs may be unavailable. Usage can arrive after a
            video finishes or be unavailable. In-flight work can exceed a budget.
          </p>
        </details>
      </fieldset>
      {preview.error && (
        <p role="alert" className="text-destructive">
          {preview.error.message}
        </p>
      )}
      {preview.data && (
        <div className="rounded-lg bg-muted/50 p-3" aria-live="polite">
          <Selection selection={preview.data} />
          {!!preview.data.warnings?.length && (
            <div className="mt-3 border-t pt-3">
              <h3 className="font-medium">Before you start</h3>
              <ul className="mt-1 list-disc space-y-1 pl-4 [overflow-wrap:anywhere]">
                {preview.data.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <p className="text-muted-foreground">
        Creating a run saves the queue. Only a connected agent can start analysis.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || preview.isPending || preview.data?.selected_ids.length === 0} type="submit">
          {preview.data ? 'Create run' : preview.isPending ? 'Checking…' : 'Preview selection'}
        </Button>
        {preview.data && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => preview.mutate(preview.variables)}>
            Refresh preview
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={busy} onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
