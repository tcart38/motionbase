import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { catalog } from '@/api/client.js'
import { select } from './Report.jsx'

// Matches RUN_DEFAULTS in backend/src/services/catalog/catalog.js (agent-made runs).
const quality = {
  approve_new: true,
  require_attribution: true,
  min_tags: 2,
  max_tags: 18,
  min_description: 50,
  min_evidence: 40,
}

function Check({ children, ...props }) {
  return (
    <label className="flex items-center gap-2">
      <input className="size-4 shrink-0 accent-primary" type="checkbox" {...props} />
      {children}
    </label>
  )
}

export default function NewRun({ initial, data, send, busy, close }) {
  const [name, setName] = useState(() => (initial ? 'Library selection' : 'Catalog ' + new Date().toLocaleDateString()))
  const [scope, setScope] = useState(initial?.scope || 'all')
  const [folder, setFolder] = useState('')
  const [limit, setLimit] = useState('')
  const [again, setAgain] = useState(false)
  const [moments, setMoments] = useState(data.moments_enabled)
  const body = {
    scope,
    folder: scope === 'folder' ? Number(folder) : undefined,
    file_ids: scope === 'ids' ? initial.file_ids : undefined,
    filters: scope === 'filtered' ? initial.filters : undefined,
    limit: Number(limit) || undefined,
    exclude_completed: !again,
    generate_moments: moments,
    require_coverage: true,
    quality,
  }
  const ready = scope !== 'folder' || !!folder
  const preview = useQuery({
    queryKey: ['catalog', 'preview', body],
    queryFn: () => catalog('/preview', body),
    enabled: ready,
    retry: false,
  })
  const found = preview.data
  const count = found?.selected_ids.length
  const submit = (event) => {
    event.preventDefault()
    if (!busy && count) send('', { ...body, name, selection_hash: found.selection_hash })
  }
  return (
    <form className="space-y-4 rounded-lg border p-4" onSubmit={submit}>
      <h2 className="text-sm font-semibold">New run</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="grid gap-1">
          Videos
          <select className={select} value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="all">Whole library</option>
            <option value="folder">A folder and its subfolders</option>
            {initial?.scope === 'ids' && <option value="ids">Selected videos</option>}
            {initial?.scope === 'filtered' && <option value="filtered">Filtered Library</option>}
          </select>
        </label>
        {scope === 'folder' && (
          <label className="grid gap-1">
            Folder
            <select className={select} value={folder} required onChange={(e) => setFolder(e.target.value)}>
              <option value="" disabled>
                Choose folder
              </option>
              {data.folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.path}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="grid gap-1">
          Name
          <Input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="grid gap-1">
          Stop after (videos)
          <Input type="number" min="1" placeholder="All" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </label>
      </div>
      <div className="grid gap-2">
        <Check checked={again} onChange={(e) => setAgain(e.target.checked)}>
          Re-analyze videos that were already cataloged
        </Check>
        <Check checked={moments} disabled={!data.moments_enabled} onChange={(e) => setMoments(e.target.checked)}>
          Suggest Moments {!data.moments_enabled && '(turn on Moments in Settings first)'}
        </Check>
      </div>
      <div aria-live="polite" className="space-y-1">
        {preview.error && (
          <p role="alert" className="text-destructive">
            {preview.error.message}
          </p>
        )}
        {preview.isFetching && <p className="text-muted-foreground">Counting videos…</p>}
        {found && (
          <p className="font-medium">
            {count ? count + (count === 1 ? ' video' : ' videos') : 'No videos match. Already cataloged and queued videos are skipped.'}
          </p>
        )}
        {!!found?.warnings?.length && (
          <details className="text-muted-foreground">
            <summary className="cursor-pointer">Check before analyzing ({found.warnings.length})</summary>
            <ul className="mt-1 list-disc space-y-1 pl-4 [overflow-wrap:anywhere]">
              {found.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !count || preview.isFetching}>
          Create run
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
