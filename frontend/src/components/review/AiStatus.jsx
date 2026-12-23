import { Link } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RiErrorWarningLine, RiPauseLine, RiPlayLine, RiSparklingLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { Spinner } from '@/components/ui/spinner.jsx'
import { updateAiConfig } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'

/** One line that says what AI tagging is doing, with the one action that fits. */
export default function AiStatus({ ai }) {
  const { isAdmin } = useAuth()
  const qc = useQueryClient()
  const pause = useMutation({
    mutationFn: (paused) => updateAiConfig({ paused }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ai'] }),
    onError: (e) => toast.error(e.message),
  })
  if (!ai || (ai.engine === 'off' && !isAdmin)) return null
  const { waiting, tagging } = ai.counts
  const setup = <Link to="/settings?tab=ai" className="shrink-0 font-medium text-foreground underline underline-offset-2">{ai.engine === 'off' ? 'Set it up' : 'AI settings'}</Link>

  let icon = <RiSparklingLine className="size-3.5 shrink-0" />
  let text
  if (ai.engine === 'off') text = 'AI tagging is off.'
  else if (ai.paused) text = `Paused${waiting ? ` · ${waiting} waiting` : ''}`
  else if (ai.problem) {
    icon = <RiErrorWarningLine className="size-3.5 shrink-0 text-warning" />
    text = ai.problem
  } else if (tagging) {
    icon = <Spinner className="size-3.5 shrink-0" />
    text = `Tagging ${ai.current?.filename ?? (tagging === 1 ? 'a video' : `${tagging} videos`)}${waiting ? ` · ${waiting} waiting` : ''}`
  } else text = waiting ? `${waiting} waiting to be tagged` : ai.auto_tag ? 'New videos are tagged automatically' : 'Nothing is waiting to be tagged'

  return (
    <div className="ml-auto flex min-w-0 max-w-full items-center gap-2 text-xs text-muted-foreground max-lg:basis-full max-lg:ml-0">
      {icon}
      <p role="status" className={ai.problem && !ai.paused ? 'min-w-0' : 'min-w-0 truncate lg:max-w-80'}>{text}</p>
      {isAdmin && (ai.engine === 'off' || (ai.problem && !ai.paused)) && setup}
      {isAdmin && ai.engine !== 'off' && (ai.paused || ai.problem || waiting + tagging > 0) && (
        <Button size="xs" variant="outline" disabled={pause.isPending} onClick={() => pause.mutate(!ai.paused && !ai.problem)}>
          {ai.paused || ai.problem ? <><RiPlayLine data-icon="inline-start" /> {ai.paused ? 'Resume' : 'Try again'}</> : <><RiPauseLine data-icon="inline-start" /> Pause</>}
        </Button>
      )}
    </div>
  )
}
