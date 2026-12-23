import React, { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { RiAddLine, RiFileCopyLine, RiKey2Line, RiArrowGoBackLine, RiHistoryLine } from '@remixicon/react'
import {
  getSettings, updateSettings, getTokens, createApiToken, revokeApiToken, getActivity, revertActivity,
} from '@/api/client.js'
import { Button } from '@/components/ui/button.jsx'
import { Input } from '@/components/ui/input.jsx'
import { Label } from '@/components/ui/label.jsx'
import { Badge } from '@/components/ui/badge.jsx'
import { Switch } from '@/components/ui/switch.jsx'
import { Skeleton } from '@/components/ui/skeleton.jsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog.jsx'
import { useAuth } from '@/context/AuthContext.jsx'
import ConfirmAction from '@/components/ConfirmAction.jsx'

export const DOCS = 'https://github.com/tcart38/motionbase/blob/main/docs'
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
// SQLite datetime('now') is UTC without a zone marker
const when = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never')

export function ConfirmationCard() {
  const { isAdmin } = useAuth()
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ['settings'], queryFn: getSettings })
  const on = data?.agent_requires_confirmation === 'true'
  const m = useMutation({
    mutationFn: (v) => updateSettings({ agent_requires_confirmation: v }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['settings'] }),
    onError: (e) => toast.error(e.message),
  })
  return (
    <Card>
      <CardContent className="flex items-start justify-between gap-4">
        <div className="grid gap-1">
          <Label htmlFor="agent-confirm" className="text-sm">Ask me before anything is added</Label>
          <p className="text-xs text-muted-foreground">
            On: tags and names from AI wait under Review until you accept them. Off: AI adds what it is sure about and only
            asks about the rest.
            {!isAdmin && ' Only an administrator can change this.'}
          </p>
        </div>
        <Switch id="agent-confirm" checked={on} disabled={!data || m.isPending || !isAdmin} onCheckedChange={(v) => m.mutate(v)} />
      </CardContent>
    </Card>
  )
}

export function TokenCard() {
  const { enabled, isAdmin } = useAuth()
  const qc = useQueryClient()
  const { data: tokens, isLoading } = useQuery({ queryKey: ['tokens'], queryFn: getTokens })
  const [name, setName] = useState('')
  const [catalogOnly, setCatalogOnly] = useState(true)
  const [created, setCreated] = useState(null)
  const [confirm, setConfirm] = useState(null)
  const create = useMutation({
    mutationFn: () => createApiToken(name.trim(), catalogOnly),
    onSuccess: (t) => { setCreated(t); setName(''); qc.invalidateQueries({ queryKey: ['tokens'] }) },
    onError: (e) => toast.error(e.message),
  })
  const revoke = useMutation({
    mutationFn: revokeApiToken,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['tokens'] }); toast.success('Token revoked') },
    onError: (e) => toast.error(e.message),
  })
  const copy = async () => {
    try { await navigator.clipboard.writeText(created.token); toast.success('Copied') } catch { toast.error('Copy failed, select the token and copy it manually') }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected apps</CardTitle>
        <CardDescription>
          The worker container and AI apps such as Claude or ChatGPT sign in with a token. You see each token once.
          {enabled && (isAdmin
            ? ' Each token belongs to the person who created it; as an administrator you see everyone\'s.'
            : ' Tokens belong to you and show only to you. Changes an agent makes are credited to you.')}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <p className="text-xs">
          Address for AI apps (MCP): <code className="select-all rounded bg-muted px-1 py-0.5 [overflow-wrap:anywhere]">{window.location.origin}/mcp</code>{' '}
          <a className="underline underline-offset-2" href={`${DOCS}/MCP.md`} target="_blank" rel="noreferrer">How to connect one</a>{' · '}
          <a className="underline underline-offset-2" href={`${DOCS}/AGENT_API.md`} target="_blank" rel="noreferrer">API reference</a>
        </p>
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate() }} className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1.5">
            <Label htmlFor="token-name">Token name</Label>
            <Input id="token-name" placeholder="e.g. worker" className="w-56" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <label className="grid gap-1.5 text-xs">Access
            <select className="h-8 rounded-md border bg-background px-2" value={catalogOnly ? 'catalog' : 'full'} onChange={e => setCatalogOnly(e.target.value === 'catalog')}>
              <option value="catalog">Tagging only (worker)</option>
              <option value="full">Whole library</option>
            </select>
          </label>
          <Button type="submit" disabled={!name.trim() || create.isPending}><RiAddLine /> Create token</Button>
        </form>

        {isLoading && <Skeleton className="h-12 w-full" />}
        {tokens && tokens.length === 0 && (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon"><RiKey2Line /></EmptyMedia>
              <EmptyTitle>No tokens yet</EmptyTitle>
              <EmptyDescription>Create one for the worker or an AI app.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {tokens?.length > 0 && (
          <ul className="divide-y rounded-lg ring-1 ring-foreground/10">
            {tokens.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 truncate text-sm font-medium">
                    {t.name} <Badge variant="secondary">{t.catalog_only ? "Tagging only" : "Whole library"}</Badge> {t.revoked_at && <Badge variant="secondary">revoked</Badge>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    <code>{t.token_prefix}…</code> · created {when(t.created_at)} · last used {when(t.last_used_at)}
                  </p>
                </div>
                {enabled && isAdmin && (
                  <div className="w-36 shrink-0 text-xs" aria-label="Owner">
                    <span className="mr-1 text-muted-foreground">Owner</span>
                    {t.owner ? <span className="font-medium">{t.owner.display_name}</span> : <span className="text-muted-foreground">none (made before login)</span>}
                  </div>
                )}
                {!t.revoked_at && (
                  <Button variant="destructive" size="sm" aria-label={`Revoke token ${t.name}`}
                    onClick={() => setConfirm({
                      title: `Revoke "${t.name}"?`,
                      description: 'Anything using this token will stop working immediately.',
                      confirmLabel: 'Revoke',
                      onConfirm: () => revoke.mutate(t.id),
                    })}>Revoke</Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <Dialog open={!!created} onOpenChange={(o) => !o && setCreated(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Copy your token now</DialogTitle>
            <DialogDescription>This is the only time it is shown. Store it somewhere safe.</DialogDescription>
          </DialogHeader>
          <div className="flex gap-2">
            <Input readOnly aria-label="New API token" value={created?.token ?? ''} className="font-mono" onFocus={(e) => e.target.select()} />
            <Button variant="outline" onClick={copy}><RiFileCopyLine /> Copy</Button>
          </div>
          <DialogFooter><Button onClick={() => setCreated(null)}>Done</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmAction request={confirm} onClose={() => setConfirm(null)} />
    </Card>
  )
}

export function ActivityCard() {
  const { isAdmin } = useAuth()
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ['activity'], queryFn: () => getActivity({ limit: 50 }) })
  const [confirm, setConfirm] = useState(null)
  const revert = useMutation({
    mutationFn: revertActivity,
    onSuccess: (r) => {
      toast.success(`Reverted ${plural(r.files_restored, 'file')}`)
      for (const k of ['activity', 'files', 'counts', 'folders']) qc.invalidateQueries({ queryKey: [k] })
    },
    onError: (e) => toast.error(e.message),
  })
  const items = data?.activity ?? []
  return (
    <Card>
      <CardHeader>
        <CardTitle>What connected apps changed</CardTitle>
        <CardDescription>Reverting puts the files back to how they were before. To undo tagging, use Review, Tagged.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading && <Skeleton className="h-12 w-full" />}
        {data && items.length === 0 && (
          <Empty className="border">
            <EmptyHeader>
              <EmptyMedia variant="icon"><RiHistoryLine /></EmptyMedia>
              <EmptyTitle>Nothing yet</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
        {items.length > 0 && (
          <ul className="divide-y rounded-lg ring-1 ring-foreground/10">
            {items.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">
                    <span className="font-medium">{a.agent_name || 'An app'}</span>{' '}
                    {a.action === 'catalog.submit' ? 'tagged' : <code className="text-xs">{a.action}</code>}{' '}
                    {a.file_count > 0 && <span className="text-muted-foreground">· {plural(a.file_count, 'file')}</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">{when(a.created_at)}</p>
                </div>
                {a.reverted_at ? (
                  <Badge variant="secondary">reverted</Badge>
                ) : a.revertable && isAdmin ? (
                  <Button variant="outline" size="sm"
                    onClick={() => setConfirm({
                      title: 'Revert this change?',
                      description: `${plural(a.file_count, 'file')} will go back to how ${a.file_count === 1 ? 'it was' : 'they were'} before. Later edits to the same files are overwritten.`,
                      confirmLabel: 'Revert',
                      onConfirm: () => revert.mutate(a.id),
                    })}><RiArrowGoBackLine /> Revert</Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <ConfirmAction request={confirm} onClose={() => setConfirm(null)} />
    </Card>
  )
}
