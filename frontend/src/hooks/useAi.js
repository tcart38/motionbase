import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { cancelTagging, getAiStatus, getFileAi, patchFile, tagWithAi } from '@/api/client.js'

export const fileAiKey = (id) => ['file', String(id), 'ai']

/** Whether AI tagging is on, what it is doing and how much is waiting. Polled faster while it works. */
export const useAiStatus = () => useQuery({
  queryKey: ['ai', 'status'],
  queryFn: getAiStatus,
  refetchInterval: (q) => (q.state.data?.counts.waiting || q.state.data?.counts.tagging ? 4000 : 20_000),
})

/** AI state of one video: waiting, tagging, done, review (with suggestions), failed or none. */
export const useFileAi = (file) => useQuery({
  queryKey: fileAiKey(file?.id),
  queryFn: () => getFileAi(file.id),
  enabled: file?.file_type === 'video',
  refetchInterval: (q) => (['waiting', 'tagging'].includes(q.state.data?.status) ? 4000 : false),
})

const plural = (n) => `${n} ${n === 1 ? 'video' : 'videos'}`

/** Queue, cancel and "never tag", each with a toast. */
export function useAiActions() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const attempt = async (work) => {
    try {
      await work()
      return true
    } catch (err) {
      const setup = err.status === 409 && err.message.includes('Settings')
      toast.error(err.message, setup ? { action: { label: 'Set up', onClick: () => navigate('/settings?tab=ai') } } : undefined)
      return false
    } finally {
      for (const key of ['ai', 'file', 'files', 'counts']) qc.invalidateQueries({ queryKey: [key] })
    }
  }
  return {
    tag: (body) => attempt(async () => {
      const r = await tagWithAi(body)
      toast.success(
        r.queued ? `${plural(r.queued)} will be tagged` : 'Already waiting to be tagged',
        r.skipped ? { description: `${r.skipped} skipped: images, missing files or marked “Never tag”.` } : undefined,
      )
    }),
    cancel: (ids) => attempt(() => cancelTagging(ids)),
    neverTag: (file, never) => attempt(async () => {
      await patchFile(file.id, { no_ai: never })
      toast.success(never ? 'AI will never tag this video' : 'AI may tag this video again', {
        action: { label: 'Undo', onClick: () => attempt(() => patchFile(file.id, { no_ai: !never })) },
      })
    }),
  }
}
