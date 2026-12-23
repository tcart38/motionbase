import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { RiSparklingLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Checkbox } from '@/components/ui/checkbox.jsx'
import { Textarea } from '@/components/ui/textarea.jsx'
import { reviewFileAi } from '@/api/client.js'
import { useFileAi } from '@/hooks/useAi.js'

/**
 * What AI suggests for one video and is waiting for a person: tags, a file name and a description.
 * Without `acceptRef` it shows its own Accept and Dismiss buttons. With it, the host accepts:
 * `acceptRef.current` is an async function while there is something to accept, else null.
 */
export default function AiSuggestions({ file, acceptRef, onDone }) {
  const { data } = useFileAi(file)
  const open = data?.status === 'review' ? data : null
  // Remount per result, so choices never carry over to another video or run.
  return open ? <Open key={`${file.id}:${open.run_id}`} file={file} ai={open} acceptRef={acceptRef} onDone={onDone} /> : null
}

function Open({ file, ai, acceptRef, onDone }) {
  const qc = useQueryClient()
  const [choices, setChoices] = useState(() => ai.proposals.map((p) => (p.near ? 'merge' : 'accept')))
  const [keepName, setKeepName] = useState(false)
  const [description, setDescription] = useState(ai.ai_description ?? '')
  const [busy, setBusy] = useState(false)
  const choose = (i, value) => setChoices((all) => all.map((c, n) => (n === i ? value : c)))
  const rename = ai.rename && !ai.rename.applied && !ai.rename.error ? ai.rename : null

  const send = useMemo(() => async (body) => {
    const result = await reviewFileAi(file.id, { run_id: ai.run_id, ...body })
    for (const key of ['file', 'files', 'counts', 'tags', 'ai']) qc.invalidateQueries({ queryKey: [key] })
    return result
  }, [file.id, ai.run_id, qc])
  const accept = () => send({ choices, keep_name: keepName, ai_description: description.trim() || null })

  useEffect(() => {
    if (!acceptRef) return undefined
    acceptRef.current = accept
    return () => { acceptRef.current = null }
  })

  const finish = async (work) => {
    setBusy(true)
    try { onDone?.((await work()).file) } catch (err) { toast.error(err.message) } finally { setBusy(false) }
  }

  return (
    <section aria-label="Suggested by AI" className="space-y-3 rounded-lg border border-primary/25 bg-primary/5 p-3">
      <h2 className="flex items-center gap-1.5 text-sm font-semibold"><RiSparklingLine className="size-4 text-primary" /> Suggested by AI</h2>

      {ai.proposals.length > 0 && (
        <ul className="space-y-2.5">
          {ai.proposals.map((p, i) => (
            <li key={i}>
              <label className="flex items-start gap-2 text-xs">
                <Checkbox className="mt-0.5" checked={choices[i] !== 'skip'} onCheckedChange={(on) => choose(i, on ? (p.near ? 'merge' : 'accept') : 'skip')} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="font-medium">{choices[i] === 'merge' ? p.near : p.name}</span>
                  <span className="text-muted-foreground"> in {p.category}</span>
                  {p.confidence != null && <span className="text-muted-foreground tabular-nums"> · {Math.round(p.confidence * 100)}% sure</span>}
                  {p.evidence && <span className="block text-muted-foreground">{p.evidence}</span>}
                </span>
              </label>
              {p.near && choices[i] !== 'skip' && (
                <Button variant="link" size="xs" className="ml-5 h-auto px-1 py-0.5" onClick={() => choose(i, choices[i] === 'merge' ? 'accept' : 'merge')}>
                  {choices[i] === 'merge' ? `Create “${p.name}” instead` : `Use your tag “${p.near}” instead`}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {rename && (
        <label className="flex items-start gap-2 text-xs">
          <Checkbox className="mt-0.5" checked={!keepName} onCheckedChange={(on) => setKeepName(!on)} />
          <span className="min-w-0 [overflow-wrap:anywhere]">Rename to <span className="font-medium">{rename.to}</span></span>
        </label>
      )}

      {ai.ai_description != null && (
        <label className="grid gap-1 text-xs">
          <span className="font-medium">Description</span>
          <Textarea rows={3} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} className="bg-background" />
        </label>
      )}

      {ai.conflicts.length > 0 && (
        <p className="text-xs text-muted-foreground">Left out because you already picked another tag there: {ai.conflicts.join(', ')}.</p>
      )}
      {ai.warnings.length > 0 && <p className="text-xs text-muted-foreground">Worth checking: {ai.warnings.join('. ')}.</p>}

      {!acceptRef && (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => finish(accept)}>Accept</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => finish(() => send({ decline: true }))}>Dismiss</Button>
        </div>
      )}
    </section>
  )
}
