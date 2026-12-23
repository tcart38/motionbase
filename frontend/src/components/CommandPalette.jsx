import { defaultFilter } from 'cmdk'
import { useAuth } from '@/context/AuthContext.jsx'
import React, { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  RiDeleteBinLine, RiSparklingLine, RiFilmLine, RiInboxLine, RiAddCircleLine, RiSettings3Line, RiFolderLine, RiPriceTag3Line,
  RiRefreshLine, RiKeyboardLine, RiContrast2Line, RiHeartLine, RiPlayLine,
} from '@remixicon/react'
import {
  CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command.jsx'
import { getFiles } from '@/api/client.js'
import { useFolders } from '@/hooks/useFolders.js'
import { useTaxonomy } from '@/hooks/useTaxonomy.js'
import { useTheme } from '@/context/ThemeContext.jsx'
import { folderPath } from '@/lib/folders.js'
import { Keys } from './ShortcutsDialog.jsx'

// Server results can match notes and captions absent from the displayed filename.
const paletteFilter = (value, search, keywords) => value.startsWith('file ') ? 1 : defaultFilter(value, search, keywords)

/** Cmd/Ctrl-K: jump to pages, folders and tags, search files, run actions. */
export default function CommandPalette({ open, onOpenChange, onScan, onShowShortcuts }) {
  const { isAdmin } = useAuth()
  const navigate = useNavigate()
  const { setTheme } = useTheme()
  const { data: folderData } = useFolders()
  const { groups } = useTaxonomy()
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')

  useEffect(() => { if (!open) setQuery('') }, [open])
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 200)
    return () => clearTimeout(t)
  }, [query])

  const { data: found } = useQuery({
    queryKey: ['files', 'palette', debounced],
    queryFn: () => getFiles({ search: debounced, limit: 6 }),
    enabled: open && debounced.length >= 2,
  })
  const fileResults = query.trim() === debounced ? found?.files ?? [] : []

  const run = (fn) => () => { onOpenChange(false); fn() }
  const go = (to) => run(() => navigate(to))
  const folders = folderData?.folders ?? []
  const tags = groups.filter((g) => !g.is_system).flatMap((g) => g.tags.map((t) => ({ ...t, category: g.name })))

  return (
    <CommandDialog filter={paletteFilter} open={open} onOpenChange={onOpenChange} title="Command palette" description="Search pages, folders, tags and files, or run an action">
      <CommandInput placeholder="Type a command or search…" value={query} onValueChange={setQuery} />
      <CommandList>
        <CommandEmpty>No results.</CommandEmpty>
        <CommandGroup heading="Go to">
          <CommandItem onSelect={go('/library')}><RiFilmLine /> Library <CommandShortcut><Keys keys={['g', 'l']} /></CommandShortcut></CommandItem>
          <CommandItem onSelect={go('/review')}><RiInboxLine /> Review <CommandShortcut><Keys keys={['g', 'r']} /></CommandShortcut></CommandItem>
          <CommandItem onSelect={go('/add-media')}><RiAddCircleLine /> Add Media <CommandShortcut><Keys keys={['g', 'a']} /></CommandShortcut></CommandItem>
          <CommandItem onSelect={go('/trash')}><RiDeleteBinLine /> Trash <CommandShortcut><Keys keys={['g', 't']} /></CommandShortcut></CommandItem>
          {isAdmin && <CommandItem onSelect={go('/settings?tab=ai')}><RiSparklingLine /> AI settings</CommandItem>}
          <CommandItem onSelect={go('/settings')}><RiSettings3Line /> Settings <CommandShortcut><Keys keys={['g', 's']} /></CommandShortcut></CommandItem>
          <CommandItem onSelect={go('/library?favorites=1')}><RiHeartLine /> Favorites</CommandItem>
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading="Actions">
          <CommandItem onSelect={run(onScan)}><RiRefreshLine /> Scan library now</CommandItem>
          <CommandItem onSelect={run(() => setTheme('light'))}><RiContrast2Line /> Theme: Light</CommandItem>
          <CommandItem onSelect={run(() => setTheme('dark'))}><RiContrast2Line /> Theme: Dark</CommandItem>
          <CommandItem onSelect={run(() => setTheme('system'))}><RiContrast2Line /> Theme: System</CommandItem>
          <CommandItem onSelect={run(onShowShortcuts)}><RiKeyboardLine /> Keyboard shortcuts <CommandShortcut><Keys keys={['?']} /></CommandShortcut></CommandItem>
        </CommandGroup>
        {fileResults.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Files">
              {fileResults.map((f) => (
                <CommandItem key={f.id} value={`file ${f.id} ${f.filename}`} onSelect={go(`/player/${f.id}`)}>
                  <RiPlayLine /> <span className="truncate">{f.filename}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
        {folders.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Folders">
              {folders.map((f) => {
                const path = folderPath(folders, f.id).join(' / ')
                return <CommandItem key={f.id} value={`folder ${path}`} onSelect={go(`/library?folder=${f.id}`)}><RiFolderLine /> {path}</CommandItem>
              })}
            </CommandGroup>
          </>
        )}
        {tags.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Filter library by tag">
              {tags.map((t) => (
                <CommandItem key={t.id} value={`tag ${t.category} ${t.name}`} onSelect={go(`/library?tags=${t.id}`)}>
                  <RiPriceTag3Line /> {t.name} <CommandShortcut>{t.category}</CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  )
}
