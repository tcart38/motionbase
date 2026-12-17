import { useAuth } from '@/context/AuthContext.jsx'
import React, { Suspense, useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import {
  RiFilmLine, RiSparklingLine, RiInboxLine, RiAddCircleLine, RiSettings3Line, RiDeleteBinLine, RiRefreshLine, RiSearchLine, RiKeyboardLine,
} from '@remixicon/react'
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent,
  SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuBadge, SidebarMenuButton,
  SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar,
} from '@/components/ui/sidebar.jsx'
import FolderTree from '@/components/library/FolderTree.jsx'
import CommandPalette from '@/components/CommandPalette.jsx'
import ShortcutsDialog from '@/components/ShortcutsDialog.jsx'
import { useHotkeys } from '@/hooks/useHotkeys.js'
import { useScan } from '@/hooks/useScan.js'
import { Spinner } from '@/components/ui/spinner.jsx'
import UserMenu from '@/components/account/UserMenu.jsx'
import { useFileCounts } from '@/hooks/useInboxCount.js'
import { useQuery } from '@tanstack/react-query'
import { catalog } from '@/api/client.js'
import { isDraft } from '@/lib/catalogDraft.js'

const navItems = [
  { to: '/library', icon: RiFilmLine, label: 'Library', total: true },
  { to: '/inbox', icon: RiInboxLine, label: 'Inbox', badge: true },
  { to: '/catalog', icon: RiSparklingLine, label: 'AI Catalog', admin: true, drafts: true },
  { to: '/add-media', icon: RiAddCircleLine, label: 'Add Media' },
  { to: '/trash', icon: RiDeleteBinLine, label: 'Trash', trash: true },
  { to: '/settings', icon: RiSettings3Line, label: 'Settings' },
]

// Wait for the lazy route to mount so the sheet can return focus to its heading.
function PageContent({ focusHeading }) {
  const { key } = useLocation()
  const { openMobile, setOpenMobile } = useSidebar()
  const previousKey = useRef(key)
  useEffect(() => {
    if (openMobile && key !== previousKey.current) {
      focusHeading.current = document.querySelector('#main-content h1') ?? document.getElementById('main-content')
      setOpenMobile(false)
    } else if (openMobile) {
      focusHeading.current = null
    }
    previousKey.current = key
  }, [key, openMobile, setOpenMobile, focusHeading])
  return <Outlet />
}

export default function Layout() {
  const focusHeading = useRef(null)
  const { isAdmin } = useAuth()
  const { scanning, scan } = useScan()
  const { data: counts } = useFileCounts()
  const inboxCount = counts?.inbox ?? 0
  // Drafts awaiting approval. Shares the AI Catalog page's query, so it adds only a slow poll while elsewhere.
  const { data: drafts = 0 } = useQuery({
    queryKey: ['catalog'],
    queryFn: () => catalog(),
    enabled: isAdmin,
    refetchInterval: 30_000,
    select: (d) => d.runs.filter(isDraft).length,
  })
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  useHotkeys({
    'mod+k': () => setPaletteOpen((o) => !o),
    '?': () => setShortcutsOpen(true),
    'g l': () => navigate('/library'),
    'g i': () => navigate('/inbox'),
    'g a': () => navigate('/add-media'),
    'g t': () => navigate('/trash'),
    'g s': () => navigate('/settings'),
    ...(isAdmin && { 'g c': () => navigate('/catalog') }),
  })
  const inFolder = pathname === '/library' && params.has('folder')

  return (
    <SidebarProvider>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:text-primary-foreground"
      >
        Skip to content
      </a>

      <Sidebar collapsible="icon" finalFocus={() => focusHeading.current || true}>
        <SidebarHeader>
          <div className="flex items-center justify-between gap-2 group-data-[collapsible=icon]:justify-center">
            <span className="px-2 py-1.5 text-base font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
              MotionBase
            </span>
            <SidebarTrigger className="hidden md:inline-flex" />
          </div>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {navItems.filter(item => !item.admin || isAdmin).map(({ to, icon: Icon, label, badge, total, trash, drafts: isDrafts }) => (
                  <SidebarMenuItem key={to}>
                    <SidebarMenuButton
                      tooltip={label}
                      isActive={(pathname === to || pathname.startsWith(`${to}/`)) && !(total && inFolder)}
                      render={<NavLink to={to} />}
                    >
                      <Icon />
                      <span>{label}</span>
                    </SidebarMenuButton>
                    {total && counts && (
                      <SidebarMenuBadge aria-label={`${counts.total} files`}>{counts.total}</SidebarMenuBadge>
                    )}
                    {trash && counts?.trash > 0 && (
                      <SidebarMenuBadge aria-label={`${counts.trash} in trash`}>{counts.trash}</SidebarMenuBadge>
                    )}
                    {isDrafts && drafts > 0 && (
                      <SidebarMenuBadge aria-label={`${drafts} ${drafts === 1 ? 'draft' : 'drafts'} to approve`}>
                        {drafts}
                      </SidebarMenuBadge>
                    )}
                    {badge && inboxCount > 0 && (
                      <SidebarMenuBadge aria-label={`${inboxCount} to review`}>
                        {inboxCount > 99 ? '99+' : inboxCount}
                      </SidebarMenuBadge>
                    )}
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
          <FolderTree />
        </SidebarContent>

        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Search and commands" onClick={() => setPaletteOpen(true)}>
                <RiSearchLine />
                <span>Search…</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Keyboard shortcuts" onClick={() => setShortcutsOpen(true)}>
                <RiKeyboardLine />
                <span>Shortcuts</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Scan now" onClick={scan} disabled={scanning}>
                <RiRefreshLine className={scanning ? 'animate-spin' : ''} />
                <span>{scanning ? 'Scanning…' : 'Scan Now'}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <UserMenu />
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>

      <SidebarInset className="min-w-0 h-svh overflow-hidden">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3 md:hidden">
          <SidebarTrigger />
          <span className="text-sm font-semibold">MotionBase</span>
        </header>
        <div id="main-content" tabIndex={-1} className="flex-1 min-h-0 overflow-y-auto outline-none">
          <Suspense fallback={<div className="flex min-h-40 items-center justify-center" aria-busy="true" aria-label="Loading"><Spinner /></div>}>
            <PageContent focusHeading={focusHeading} />
          </Suspense>
        </div>
      </SidebarInset>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onScan={scan}
        onShowShortcuts={() => setShortcutsOpen(true)}
      />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </SidebarProvider>
  )
}
