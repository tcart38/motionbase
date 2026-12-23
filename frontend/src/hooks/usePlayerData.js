import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getFile, getGroup, getSettings, getMoments, getProposals, getScenes, getTranscript, removeFromGroup, ungroupGroup, updateGroup, createGroup, addToGroup } from '@/api/client.js'
import { momentsKey } from '@/components/player/MomentsPanel.jsx'
import { proposalsKey } from '@/components/player/SuggestionsPanel.jsx'
import { transcriptKey } from '@/components/player/TranscriptPanel.jsx'
import { clipsOf } from '@/components/player/GroupPanels.jsx'
import { useBulkActions } from '@/hooks/useBulkActions.js'

// Undo of "Remove from group": put the clip back at its old position. When the group dissolved
// (it needs two clips) it is created again in the same order.
async function restoreMembership(gid, order, title) {
  let exists = true
  try { await getGroup(gid) } catch { exists = false }
  if (!exists) { await createGroup(order, title); return }
  await addToGroup(gid, order)
  await updateGroup(gid, { order })
}

/** Everything the Player page loads for one file (file, settings, moments, suggestions, group) plus the cache update and group actions. */
export function usePlayerData(id) {
  const qc = useQueryClient()
  const bulk = useBulkActions()
  const { data: file, isLoading, isError } = useQuery({ queryKey: ['file', id], queryFn: () => getFile(id) })
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: getSettings, staleTime: 60_000 })
  const momentsOn = settings?.moments_enabled === 'true' || settings?.moments_enabled === true
  const { data: momentData } = useQuery({ queryKey: momentsKey(id), queryFn: () => getMoments(id), enabled: momentsOn && file?.file_type === 'video' })
  const { data: proposalData } = useQuery({ queryKey: proposalsKey(id), queryFn: () => getProposals(id), enabled: momentsOn && file?.file_type === 'video' })
  const isVideo = file?.file_type === 'video'
  const { data: transcript } = useQuery({
    queryKey: transcriptKey(id),
    queryFn: () => getTranscript(id),
    enabled: isVideo,
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 2500 : false),
  })
  const { data: scenes } = useQuery({ queryKey: ['file', String(id), 'scenes'], queryFn: () => getScenes(id), enabled: isVideo, staleTime: 60_000, retry: false })
  const suggestionCount = proposalData?.pending_count ?? 0
  const { data: group } = useQuery({
    queryKey: ['group', file?.group_id],
    queryFn: () => getGroup(file.group_id),
    enabled: !!file?.group_id,
  })

  const applyUpdate = useCallback((updated) => {
    qc.setQueryData(['file', String(updated.id)], updated)
    qc.invalidateQueries({ queryKey: ['files'] })
    qc.invalidateQueries({ queryKey: ['counts'] })
    qc.invalidateQueries({ queryKey: ['file', String(updated.id), 'history'] })
  }, [qc])

  const groupActions = {
    rename: async (to) => {
      const from = group?.title ?? file.group_title
      await bulk.renameGroup(file.group_id, from, to)
    },
    remove: () => {
      const gid = file.group_id, fid = file.id
      const order = clipsOf(group).map((m) => m.id)
      const title = group?.title
      return bulk.run(
        'Removed from the group',
        () => removeFromGroup(gid, [fid]),
        () => restoreMembership(gid, order, title),
      )
    },
    ungroup: () => {
      const order = clipsOf(group).map((m) => m.id)
      const title = group?.title
      return bulk.run(
        `Ungrouped ${order.length} clips`,
        () => ungroupGroup(file.group_id),
        () => createGroup(order, title),
      )
    },
  }

  return { file, isLoading, isError, momentsOn, momentData, transcript, scenes, suggestionCount, group, applyUpdate, groupActions }
}
