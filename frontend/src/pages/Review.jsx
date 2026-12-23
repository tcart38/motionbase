import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import PageHeader from '@/components/PageHeader.jsx'
import ReviewQueue from '@/components/review/ReviewQueue.jsx'
import AiStatus from '@/components/review/AiStatus.jsx'
import { FailedList, HistoryList, TaggingList } from '@/components/review/TaggingLists.jsx'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.jsx'
import { useAuth } from '@/context/AuthContext.jsx'
import { useAiStatus } from '@/hooks/useAi.js'
import { useFileCounts } from '@/hooks/useInboxCount.js'

const Count = ({ n }) => (n > 0 ? <span className="ml-1 tabular-nums text-muted-foreground">{n}</span> : null)

/** Everything between "a video arrived" and "its tags are confirmed", in one place. */
export default function Review() {
  const { isAdmin } = useAuth()
  const [params, setParams] = useSearchParams()
  const { data: counts } = useFileCounts()
  const { data: ai } = useAiStatus()
  const qc = useQueryClient()
  const busy = ai && `${ai.counts.waiting}/${ai.counts.tagging}/${ai.counts.failed}`
  // Each finished video changes tags, names and the lists here.
  useEffect(() => {
    if (busy) for (const queryKey of [['files'], ['counts'], ['tags'], ['ai', 'queue'], ['ai', 'history']]) qc.invalidateQueries({ queryKey })
  }, [busy, qc])
  const tabs = [
    { value: 'review', label: 'To review', count: counts?.inbox },
    ...(isAdmin ? [
      { value: 'tagging', label: 'Being tagged', count: ai && ai.counts.waiting + ai.counts.tagging, List: TaggingList },
      { value: 'failed', label: 'Couldn’t tag', count: ai?.counts.failed, List: FailedList },
      { value: 'history', label: 'Tagged', List: HistoryList },
    ] : []),
  ]
  const tab = tabs.some((t) => t.value === params.get('tab')) ? params.get('tab') : 'review'

  return (
    <Tabs value={tab} onValueChange={(v) => setParams(v === 'review' ? {} : { tab: v }, { replace: true })} className="h-full min-h-0 gap-0">
      <PageHeader title="Review" className="gap-x-4 border-b px-4 py-2.5">
        {tabs.length > 1 && (
          <div className="-my-1 max-w-full overflow-x-auto py-1 max-sm:order-last max-sm:basis-full">
            <TabsList>
              {tabs.map((t) => <TabsTrigger key={t.value} value={t.value}>{t.label}<Count n={t.count} /></TabsTrigger>)}
            </TabsList>
          </div>
        )}
        <AiStatus ai={ai} />
      </PageHeader>
      <TabsContent value="review" className="min-h-0 flex-1"><ReviewQueue /></TabsContent>
      {tabs.filter((t) => t.List).map(({ value, List }) => (
        <TabsContent key={value} value={value} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-6"><List /></div>
        </TabsContent>
      ))}
    </Tabs>
  )
}
