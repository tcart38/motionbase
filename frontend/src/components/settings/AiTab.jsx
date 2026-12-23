import { useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RiCheckLine, RiErrorWarningLine, RiExternalLinkLine, RiFileCopyLine } from '@remixicon/react'
import { toast } from 'sonner'
import LoadError from '@/components/LoadError.jsx'
import { ActivityCard, ConfirmationCard, DOCS, TokenCard } from '@/components/settings/ConnectedApps.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Label } from '@/components/ui/label.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Spinner } from '@/components/ui/spinner.jsx'
import { Switch } from '@/components/ui/switch.jsx'
import { Textarea } from '@/components/ui/textarea.jsx'
import {
  catalog, controlWorker, getAiConfig, getAiModels, getCategories, getSettings, getStyleGuide, testAi, updateAiConfig, updateSettings, updateStyleGuide,
} from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import { copyText } from '@/lib/copy.js'
import { cn } from '@/lib/utils.js'

const selectClass = 'h-8 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40'

const useConfig = () => useQuery({ queryKey: ['ai', 'config'], queryFn: getAiConfig, 
  // Quick while someone is signing a worker in, so the link, code and result show up right away.
  refetchInterval: (q) => (q.state.data?.workers?.some((w) => w.login && !['done', 'failed'].includes(w.login.state)) ? 2_000 : 10_000) })

function useSave() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: updateAiConfig,
    onSuccess: (saved) => {
      qc.setQueryData(['ai', 'config'], (old) => ({ ...old, ...saved }))
      qc.invalidateQueries({ queryKey: ['ai'] })
    },
    onError: (e) => toast.error(e.message),
  })
}

function SwitchRow({ label, hint, checked, disabled, onChange, children }) {
  const id = useId()
  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-4">
        <div className="grid gap-0.5">
          <Label htmlFor={id}>{label}</Label>
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
        <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
      </div>
      {children}
    </div>
  )
}

const ENGINES = [
  ['off', 'Off', 'Nothing is sent anywhere. You tag by hand, or from a connected AI app.'],
  ['api', 'API key or your own AI server', 'MotionBase asks the AI directly. Works with Gemini, OpenAI, Claude, and servers such as Ollama or LM Studio.'],
  ['worker', 'Worker container', 'A second container uses an AI subscription you already have, through the Codex, Claude or Gemini command line tool.'],
]

function EngineCard({ config }) {
  const save = useSave()
  const chosen = (save.isPending && save.variables.engine) || config.engine
  return (
    <Card>
      <CardHeader>
        <CardTitle>How videos get tagged</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-5">
        <fieldset className="grid gap-2" disabled={save.isPending}>
          <legend className="sr-only">How videos get tagged</legend>
          {ENGINES.map(([value, label, hint]) => (
            <label key={value} className={cn(
              'flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-focus-visible:ring-2 has-focus-visible:ring-ring/40',
              chosen === value ? 'border-primary bg-primary/5' : 'hover:bg-muted',
            )}>
              <input type="radio" name="engine" value={value} checked={chosen === value} onChange={() => save.mutate({ engine: value })} className="mt-0.5 accent-primary outline-none" />
              <span className="grid gap-0.5 text-xs">
                <span className="font-medium">{label}</span>
                <span className="text-muted-foreground">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {config.engine === 'api' && <ApiForm key={config.provider + config.base_url + config.model + config.max_frames + config.has_key} config={config} />}
        {config.engine === 'worker' && <WorkerStatus config={config} />}
      </CardContent>
    </Card>
  )
}

function ApiForm({ config }) {
  const save = useSave()
  const [form, setForm] = useState({ provider: config.provider, base_url: config.base_url, model: config.model, max_frames: String(config.max_frames), api_key: '' })
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value })
  const info = config.providers[form.provider]
  const local = form.provider === 'local'
  const changed = form.api_key || ['provider', 'base_url', 'model'].some((k) => form[k].trim() !== config[k]) || Number(form.max_frames) !== config.max_frames
  const moved = form.provider !== config.provider || form.base_url.trim() !== config.base_url
  const hasKey = config.has_key && !moved
  const models = useMutation({ mutationFn: getAiModels, onError: (e) => toast.error(e.message) })
  const test = useMutation({ mutationFn: testAi })
  const submit = (e) => {
    e.preventDefault()
    const { api_key, ...rest } = form
    save.mutate({ ...rest, base_url: form.base_url.trim(), model: form.model.trim(), max_frames: Number(form.max_frames), ...(api_key && { api_key }) }, { onSuccess: () => toast.success('Saved') })
  }
  return (
    <form onSubmit={submit} className="grid gap-4 border-t pt-4">
      <div className="grid gap-1.5">
        <Label htmlFor="ai-provider">AI service</Label>
        <select id="ai-provider" className={cn(selectClass, 'w-full max-w-sm')} value={form.provider}
          onChange={(e) => setForm({ ...form, provider: e.target.value, base_url: '', model: '', api_key: '' })}>
          {Object.entries(config.providers).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
        </select>
        <p className="text-xs text-muted-foreground">
          {form.provider === 'gemini'
            ? 'Watches the whole video with its sound. The video is uploaded to Google and deleted there afterwards.'
            : `Looks at pictures from the video and reads what is said.${local ? ' Nothing leaves your network if the server is yours.' : ' Pictures and the transcript go to this service.'}`}
        </p>
      </div>
      {local && (
        <div className="grid gap-1.5">
          <Label htmlFor="ai-url">Server address</Label>
          <Input id="ai-url" type="url" required className="max-w-sm" placeholder="http://192.168.1.10:11434" value={form.base_url} onChange={set('base_url')} />
          <p className="text-xs text-muted-foreground">Any server that speaks the OpenAI format. “localhost” means the MotionBase container itself, so use the server’s network address.</p>
        </div>
      )}
      <div className="grid gap-1.5">
        <Label htmlFor="ai-key">API key{local && ' (only if your server needs one)'}</Label>
        <div className="flex max-w-sm gap-2">
          <Input id="ai-key" type="password" autoComplete="off" placeholder={hasKey ? 'Saved. Type to replace it' : ''} value={form.api_key} onChange={set('api_key')} />
          {hasKey && <Button type="button" variant="outline" disabled={save.isPending} onClick={() => save.mutate({ api_key: '' })}>Remove</Button>}
        </div>
        <p className="text-xs text-muted-foreground">Stored on your server and never shown again.{info.needs_key && ' Set a spending limit with the service if you want one.'}</p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="ai-model">Model</Label>
        <div className="flex max-w-sm gap-2">
          <Input id="ai-model" list="ai-models" autoComplete="off" value={form.model} onChange={set('model')} />
          <Button type="button" variant="outline" disabled={changed && !models.data ? moved || !!form.api_key : models.isPending} onClick={() => models.mutate()}>{models.isPending ? <Spinner /> : 'List models'}</Button>
        </div>
        <datalist id="ai-models">{models.data?.models.map((m) => <option key={m} value={m} />)}</datalist>
        <p className="text-xs text-muted-foreground">
          {models.data ? `${models.data.models.length} models found. Start typing to pick one that can see pictures.` : 'It has to understand pictures. Save the key or address first to list the models.'}
        </p>
      </div>
      {form.provider !== 'gemini' && (
        <div className="grid gap-1.5">
          <Label htmlFor="ai-frames">Most pictures per video</Label>
          <Input id="ai-frames" type="number" min="4" max="100" required className="w-24" value={form.max_frames} onChange={set('max_frames')} />
          <p className="text-xs text-muted-foreground">More pictures catch more detail and cost more. Small local models often do better with 8 to 16.</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!changed || save.isPending}>Save</Button>
        <Button type="button" variant="outline" disabled={!!changed || !!config.not_ready || test.isPending} onClick={() => test.mutate()}>
          {test.isPending && <Spinner data-icon="inline-start" />} Test connection
        </Button>
        <p role="status" className="min-w-0 basis-60 flex-1 text-xs [overflow-wrap:anywhere]">
          {test.isPending ? 'Asking the model about a test picture…'
            : test.error ? <span className="text-destructive">{test.error.message}</span>
            : test.data ? <span className={test.data.ok ? 'text-success' : 'text-warning'}>{test.data.message} ({test.data.seconds} s)</span>
            : !changed && config.not_ready ? <span className="text-muted-foreground">{config.not_ready.replace(' in Settings → AI', '')}</span> : null}
        </p>
      </div>
    </form>
  )
}

const WORKER_AIS = {
  codex: { label: 'Codex', models: ['gpt-6.3-astra'], hint: 'Watches the whole video with its sound. Slower, and uses more of your plan.', note: 'The model needs Video Understanding. ' },
  claude: { label: 'Claude', models: ['sonnet', 'opus', 'haiku'], hint: 'Looks at pictures from the video and reads what is said. Faster and lighter.' },
  gemini: { label: 'Gemini', models: [], noEffort: true },
  command: { label: 'Your command', models: [], noEffort: true },
}

function WorkerModel({ worker, config }) {
  const save = useSave()
  const id = useId()
  const saved = { model: '', effort: '', ...config.worker_ai[worker.runner] }
  const [form, setForm] = useState(saved)
  const info = WORKER_AIS[worker.runner]
  if (!info) return null
  const changed = form.model.trim() !== saved.model || form.effort !== saved.effort
  return (
    <form className="grid gap-2" onSubmit={(e) => {
      e.preventDefault()
      save.mutate({ worker_ai: { ...config.worker_ai, [worker.runner]: { model: form.model.trim(), effort: form.effort } } }, { onSuccess: () => toast.success('Saved. Used from the next video on.') })
    }}>
      <div className="flex flex-wrap items-end gap-2">
        <div className="grid gap-1.5">
          <Label htmlFor={id + 'm'}>{info.label} model</Label>
          <Input id={id + 'm'} list={id + 'l'} autoComplete="off" maxLength={100} className="w-52" placeholder={worker.model ? `Standard (${worker.model})` : 'Standard'}
            value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
          <datalist id={id + 'l'}>{info.models.map((m) => <option key={m} value={m} />)}</datalist>
        </div>
        {!info.noEffort && (
          <div className="grid gap-1.5">
            <Label htmlFor={id + 'e'}>Effort</Label>
            <select id={id + 'e'} className={selectClass} value={form.effort} onChange={(e) => setForm({ ...form, effort: e.target.value })}>
              <option value="">Standard{worker.effort && ` (${worker.effort})`}</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="xhigh">Extra high</option>
            </select>
          </div>
        )}
        <Button type="submit" disabled={!changed || save.isPending}>Save</Button>
      </div>
      <p className="text-muted-foreground">{info.note}{!info.noEffort && 'More effort can be more accurate, but is slower and uses more of your plan.'}</p>
    </form>
  )
}

function useWorker(name) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body) => controlWorker({ name, ...body }),
    onSuccess: (r) => { qc.setQueryData(['ai', 'config'], (old) => ({ ...old, ...r })); qc.invalidateQueries({ queryKey: ['ai'] }) },
    onError: (e) => toast.error(e.message),
  })
}

function SignInSteps({ login, control }) {
  const [code, setCode] = useState('')
  const id = useId()
  const { label } = WORKER_AIS[login.ai]
  const cancel = <Button type="button" size="sm" variant="ghost" disabled={control.isPending} onClick={() => control.mutate({ action: 'cancel' })}>Cancel</Button>
  if (login.state === 'failed') {
    return (
      <div className="grid gap-2">
        <p role="alert" className="text-destructive [overflow-wrap:anywhere]">Signing in to {label} did not work. {login.error}</p>
        <div className="flex gap-2">
          <Button type="button" size="sm" disabled={control.isPending} onClick={() => control.mutate({ action: 'sign-in', ai: login.ai })}>Try again</Button>
          {cancel}
        </div>
      </div>
    )
  }
  if (login.state !== 'waiting' || !login.url) {
    return <div className="flex flex-wrap items-center gap-2"><p role="status" className="flex items-center gap-2"><Spinner /> {login.state === 'checking' ? 'Checking the code…' : `Asking ${label} for a sign-in link…`}</p>{cancel}</div>
  }
  const open = <Button size="sm" variant="outline" className="w-fit" nativeButton={false} render={<a href={login.url} target="_blank" rel="noreferrer" />}>Open the {label} sign-in page <RiExternalLinkLine data-icon="inline-end" /></Button>
  return login.code ? (
    <ol className="grid list-decimal gap-3 pl-4">
      <li><div className="grid gap-1.5">Open this page and sign in to your account.{open}</div></li>
      <li>
        <div className="grid gap-1.5">
          Enter this code there. It works for 15 minutes.
          <span className="flex items-center gap-2">
            <code className="select-all rounded-md border bg-background px-2.5 py-1 text-base font-medium tracking-widest" aria-label="Sign-in code">{login.code}</code>
            <Button type="button" size="sm" variant="ghost" onClick={() => copyText(login.code).then(() => toast.success('Code copied'), () => toast.error('Could not copy'))}><RiFileCopyLine data-icon="inline-start" /> Copy</Button>
          </span>
        </div>
      </li>
      <li className="list-none"><div className="flex flex-wrap items-center gap-2"><p role="status" className="flex items-center gap-2 text-muted-foreground"><Spinner /> Waiting for you to finish there…</p>{cancel}</div></li>
    </ol>
  ) : (
    <ol className="grid list-decimal gap-3 pl-4">
      <li><div className="grid gap-1.5">Open this page and sign in to your account.{open}</div></li>
      <li>
        <form className="grid gap-1.5" onSubmit={(e) => { e.preventDefault(); control.mutate({ action: 'code', code }) }}>
          <Label htmlFor={id} className="text-xs font-normal">Paste the code it gives you.</Label>
          <span className="flex max-w-sm gap-2">
            <Input id={id} autoComplete="off" spellCheck={false} required value={code} onChange={(e) => setCode(e.target.value)} />
            <Button type="submit" disabled={!code.trim() || control.isPending}>Continue</Button>
            {cancel}
          </span>
        </form>
      </li>
    </ol>
  )
}

function WorkerItem({ worker: w, config }) {
  const control = useWorker(w.name)
  const name = (ai) => WORKER_AIS[ai]?.label ?? ai
  const choices = w.service ? [...new Set(['codex', 'claude', w.runner])] : []
  return (
    <li className="grid gap-3 rounded-lg border p-3">
      <p className="flex items-start gap-2">
        {w.online ? <RiCheckLine className="mt-0.5 size-3.5 shrink-0 text-success" /> : <RiErrorWarningLine className="mt-0.5 size-3.5 shrink-0 text-warning" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium">{w.name}</span> {w.online ? 'is connected' : 'stopped answering'}
          <span className="text-muted-foreground">{[!w.service && name(w.runner), w.detail].filter(Boolean).map((x) => ` · ${x}`)}</span>
        </span>
      </p>
      {w.online && w.service && (
        <fieldset className="grid gap-2" disabled={control.isPending}>
          <legend className="mb-2 font-medium">Which AI it uses</legend>
          {choices.map((ai) => {
            const login = w.login?.ai === ai && w.login.state !== 'done' ? w.login : null
            return (
              <div key={ai} className={cn('rounded-lg border', w.runner === ai && 'border-primary bg-primary/5')}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
                  <label className="flex min-w-48 flex-1 cursor-pointer items-start gap-3">
                    <input type="radio" name={'ai-' + w.name} checked={w.runner === ai} onChange={() => control.mutate({ action: 'use', ai })}
                      className="mt-0.5 rounded-full accent-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
                    <span className="grid gap-0.5"><span className="font-medium">{name(ai)}</span><span className="text-muted-foreground">{WORKER_AIS[ai]?.hint}</span></span>
                  </label>
                  <span className="flex items-center gap-2">
                    <span className={w.signed_in[ai] ? 'text-success' : 'text-muted-foreground'}>{w.signed_in[ai] ? 'Signed in' : 'Not signed in'}</span>
                    {['codex', 'claude'].includes(ai) && !login && (
                      <Button type="button" size="sm" variant={w.signed_in[ai] ? 'ghost' : w.runner === ai ? 'default' : 'outline'} aria-label={`Sign in to ${name(ai)}${w.signed_in[ai] ? ' again' : ''}`}
                        onClick={() => control.mutate({ action: 'sign-in', ai })}>{w.signed_in[ai] ? 'Sign in again' : 'Sign in'}</Button>
                    )}
                  </span>
                </div>
                {login && <div className="border-t p-3"><SignInSteps login={login} control={control} /></div>}
              </div>
            )
          })}
          {w.active && w.active !== w.runner && <p role="status" className="text-muted-foreground">Finishing the current video with {name(w.active)} first.</p>}
        </fieldset>
      )}
      {w.online && <WorkerModel key={w.runner + JSON.stringify(config.worker_ai[w.runner])} worker={w} config={config} />}
    </li>
  )
}

function WorkerStatus({ config }) {
  return (
    <div className="grid gap-3 border-t pt-4 text-xs">
      {config.workers.length > 0
        ? <ul className="grid gap-3" aria-label="Workers">{config.workers.map((w) => <WorkerItem key={w.name} worker={w} config={config} />)}</ul>
        : <p role="status">No worker has connected yet.</p>}
      <details open={!config.workers.length}>
        <summary className="cursor-pointer font-medium">Set up a worker</summary>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-muted-foreground">
          <li>Below, under Connected apps, create a token with access “Tagging only (worker)”.</li>
          <li>Add a second container with the image <code className="select-all">ghcr.io/tcart38/motionbase-worker:latest</code>. On Unraid: Docker, Add Container.</li>
          <li>Give it <code>MOTIONBASE_URL</code> = <code className="select-all [overflow-wrap:anywhere]">{window.location.origin}</code> and <code>MOTIONBASE_TOKEN</code> = your token. Keep <code>/config</code> on a persistent folder.</li>
          <li>Start it. It shows up here, and you choose the AI and sign in on this page.</li>
        </ol>
        <p className="mt-2"><a className="underline underline-offset-2" href={`${DOCS}/CATALOG_WORKER.md`} target="_blank" rel="noreferrer">Full worker guide</a></p>
      </details>
    </div>
  )
}

function WhenCard({ config }) {
  const save = useSave()
  const [rule, setRule] = useState(config.naming_rule)
  useEffect(() => setRule(config.naming_rule), [config.naming_rule])
  return (
    <Card>
      <CardHeader><CardTitle>What happens by itself</CardTitle></CardHeader>
      <CardContent className="grid gap-5">
        <SwitchRow label="Tag new videos automatically" checked={config.auto_tag} disabled={save.isPending} onChange={(v) => save.mutate({ auto_tag: v })}
          hint={config.engine === 'off' ? 'Starts working once you choose how videos get tagged above.' : 'Videos added from now on. Older ones wait until you ask for them under Review, Being tagged.'} />
        <SwitchRow label="Give videos a clear file name" checked={config.rename} disabled={save.isPending} onChange={(v) => save.mutate({ rename: v })}
          hint="Renames the file on disk while tagging. Names you typed yourself are never changed, and undo brings the old name back.">
          {config.rename && (
            <form className="grid gap-1.5" onSubmit={(e) => { e.preventDefault(); save.mutate({ naming_rule: rule }, { onSuccess: () => toast.success('Naming rule saved') }) }}>
              <Label htmlFor="naming-rule" className="text-xs">How names should look</Label>
              <Textarea id="naming-rule" rows={3} maxLength={2000} value={rule} onChange={(e) => setRule(e.target.value)} />
              <div className="flex gap-2">
                <Button size="sm" type="submit" disabled={rule === config.naming_rule || save.isPending}>Save</Button>
                {rule !== config.default_naming_rule && <Button size="sm" type="button" variant="ghost" onClick={() => setRule(config.default_naming_rule)}>Use the standard rule</Button>}
              </div>
            </form>
          )}
        </SwitchRow>
        <SwitchRow label="Write down what is said and find scene changes" checked={config.background} disabled={save.isPending} onChange={(v) => save.mutate({ background: v })}
          hint={!config.background_status.can_transcribe
            ? 'Scene changes work. Speech recognition is not installed on this server.'
            : `Runs on your server, one video at a time. ${config.background_status.without_transcript ? `${config.background_status.without_transcript} of ${config.background_status.videos} videos still need a transcript.` : 'Every video is done.'}`} />
      </CardContent>
    </Card>
  )
}

function RulesCard() {
  const qc = useQueryClient()
  const { data: guide } = useQuery({ queryKey: ['ai', 'style-guide'], queryFn: getStyleGuide, staleTime: 60_000 })
  const { data: categories } = useQuery({ queryKey: ['categories'], queryFn: getCategories })
  const { data: policies } = useQuery({ queryKey: ['catalog'], queryFn: () => catalog() })
  const [text, setText] = useState('')
  useEffect(() => { if (guide) setText(guide.text ?? '') }, [guide])
  const onError = (e) => toast.error(e.message)
  const save = useMutation({ mutationFn: () => updateStyleGuide(text), onError, onSuccess: () => { qc.invalidateQueries({ queryKey: ['ai', 'style-guide'] }); toast.success('Rules saved') } })
  const policy = useMutation({ mutationFn: ({ id, value }) => catalog('/policy/' + id, { policy: value }), onError, onSettled: () => qc.invalidateQueries({ queryKey: ['catalog'] }) })
  const rows = policies?.categories ?? []
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your tagging rules</CardTitle>
        <CardDescription>Every AI reads these, together with the descriptions of your categories and tags under Taxonomy.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <form className="grid gap-1.5" onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
          <Label htmlFor="style-guide">In your own words</Label>
          <Textarea id="style-guide" rows={5} value={text} onChange={(e) => setText(e.target.value)} disabled={!guide}
            placeholder="e.g. Use singular nouns. Only tag a brand when its logo is visible." />
          <Button size="sm" type="submit" className="justify-self-start" disabled={!guide || text === (guide.text ?? '') || save.isPending}>Save</Button>
        </form>
        {rows.length > 0 && (
          <div className="grid gap-1.5">
            <h3 className="text-xs font-medium">When AI wants a tag you don’t have yet</h3>
            <ul className="divide-y rounded-lg border">
              {rows.map((c) => (
                <li key={c.id}>
                  <label className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{categories?.find((x) => x.id === c.id)?.name ?? c.name}</span>
                    <select className={selectClass} value={c.catalog_policy} disabled={policy.isPending} onChange={(e) => policy.mutate({ id: c.id, value: e.target.value })}>
                      <option value="locked">Only use existing tags</option>
                      <option value="suggest">Ask me first</option>
                      <option value="expand">Create it</option>
                    </select>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function MomentsCard() {
  const qc = useQueryClient()
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: getSettings })
  const on = settings?.moments_enabled === 'true' || settings?.moments_enabled === true
  const save = useMutation({
    mutationFn: (changes) => updateSettings(changes),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['settings'] }) },
    onError: (e) => toast.error(e.message),
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle>Moments</CardTitle>
        <CardDescription>Named parts of a video that you can search for. AI adds them while it tags. Turning this off hides them; nothing is deleted.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <Switch id="moments-enabled" checked={on} disabled={!settings || save.isPending} onCheckedChange={(v) => save.mutate({ moments_enabled: v })} />
          <Label htmlFor="moments-enabled">Use moments</Label>
        </div>
        {on && (
          <div className="flex items-center gap-3">
            <Switch id="moments-auto" checked={String(settings?.moments_auto_accept) !== 'false'} disabled={save.isPending} onCheckedChange={(v) => save.mutate({ moments_auto_accept: v })} />
            <Label htmlFor="moments-auto">Add moments from AI without asking me</Label>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

export default function AiTab() {
  const { isAdmin } = useAuth()
  return (
    <div className="grid gap-4">
      {isAdmin && <AdminCards />}
      <TokenCard />
      <ActivityCard />
    </div>
  )
}

function AdminCards() {
  const { data: config, error, refetch } = useConfig()
  if (error && !config) return <LoadError title="Could not load the AI settings" error={error} retry={refetch} />
  if (!config) return <Skeleton className="h-60" aria-label="Loading" />
  return (
    <>
      <EngineCard config={config} />
      <WhenCard config={config} />
      <ConfirmationCard />
      <RulesCard />
      <MomentsCard />
    </>
  )
}
