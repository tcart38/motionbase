import PageHeader from '@/components/PageHeader.jsx'
import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.jsx'
import GeneralTab from '@/components/settings/GeneralTab.jsx'
import AppearanceTab from '@/components/settings/AppearanceTab.jsx'
import TaxonomyTab from '@/components/settings/TaxonomyTab.jsx'
import FoldersTab from '@/components/settings/FoldersTab.jsx'
import AccountsTab from '@/components/settings/AccountsTab.jsx'
import DataTab from '@/components/settings/DataTab.jsx'
import { getUsers } from '@/api/client.js'
import { Badge } from '@/components/ui/badge.jsx'
import { useAuth } from '@/context/AuthContext.jsx'
import AiTab from '@/components/settings/AiTab.jsx'

const ALL_TABS = [
  { value: 'general', label: 'General', Component: GeneralTab },
  { value: 'ai', label: 'AI', Component: AiTab },
  { value: 'appearance', label: 'Appearance', Component: AppearanceTab },
  { value: 'taxonomy', label: 'Taxonomy', Component: TaxonomyTab },
  { value: 'folders', label: 'Folders', Component: FoldersTab },
  { value: 'data', label: 'Data', Component: DataTab, adminOnly: true },
  { value: 'accounts', label: 'Accounts', Component: AccountsTab },
]

export default function Settings() {
  const [params, setParams] = useSearchParams()
  const { isAdmin, enabled } = useAuth()
  const { data: usersData } = useQuery({ queryKey: ['users'], queryFn: getUsers, enabled: enabled && isAdmin, refetchInterval: 60_000 })
  const pending = enabled && isAdmin ? usersData?.pending_count ?? 0 : 0
  const TABS = ALL_TABS.filter((t) => !t.adminOnly || isAdmin)
  const wanted = params.get('tab') === 'agent' ? 'ai' : params.get('tab') // older links
  const current = TABS.some((t) => t.value === wanted) ? wanted : 'general'
  const activeTab = React.useRef(null)
  React.useEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current])
  return (
    <div className="mx-auto max-w-4xl p-4 md:p-6">
      <PageHeader title="Settings" className="mb-4" />
      <Tabs value={current} onValueChange={(v) => setParams(v === 'general' ? {} : { tab: v }, { replace: true })}>
        <div className="-mx-1 overflow-x-auto px-1">
          <TabsList>
            {TABS.map((t) => <TabsTrigger ref={current === t.value ? activeTab : null} key={t.value} value={t.value}>
                {t.label}
                {t.value === 'accounts' && pending > 0 && (
                  <Badge className="ml-1.5 h-4 min-w-4 px-1 tabular-nums" aria-label={`${pending} sign-ups waiting for approval`}>{pending}</Badge>
                )}
              </TabsTrigger>)}
          </TabsList>
        </div>
        {TABS.map(({ value, Component }) => (
          <TabsContent key={value} value={value} className="mt-2"><Component /></TabsContent>
        ))}
      </Tabs>
    </div>
  )
}
