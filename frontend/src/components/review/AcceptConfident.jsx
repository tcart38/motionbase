import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'

/** Accept many suggestions at once: only videos where AI was sure of every tag. Shows the effect first. */
export default function AcceptConfident({ run, act }) {
  const [plan, setPlan] = useState(null)
  const path = `/${run.id}/approve-reviews`
  const preview = (e) => {
    e.preventDefault()
    const min_confidence = Number(new FormData(e.currentTarget).get('confidence')) / 100
    act.mutate({ path, body: { min_confidence, dry_run: true } }, { onSuccess: (r) => setPlan({ ...r, min_confidence }) })
  }
  const n = plan?.clips.length
  return (
    <details className="text-xs">
      <summary className="cursor-pointer font-medium">Accept several at once</summary>
      <form onSubmit={preview} className="mt-2 flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          AI is at least this sure (%)
          <Input type="number" name="confidence" min="0" max="100" required defaultValue={90} className="w-28" onChange={() => setPlan(null)} />
        </label>
        <Button type="submit" variant="outline" disabled={act.isPending}>See what changes</Button>
      </form>
      {plan && (
        <div aria-live="polite" className="mt-3 space-y-2">
          <p>{n === 1 ? '1 video' : `${n} videos`} would get {plan.assignments} tags. {plan.skipped} stay in To review.</p>
          {plan.new_names.length > 0 && <p>New tags: {plan.new_names.map((t) => `${t.label} (${t.count})`).join(', ')}</p>}
          {n > 0 && (
            <Button disabled={act.isPending} onClick={() => act.mutate(
              { path, body: { min_confidence: plan.min_confidence, dry_run: false, preview_hash: plan.preview_hash } },
              { onSuccess: () => { setPlan(null); toast.success(`Accepted ${n}`) } },
            )}>Accept {n}</Button>
          )}
        </div>
      )}
    </details>
  )
}
