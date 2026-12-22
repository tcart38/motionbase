import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { catalog } from '@/api/client.js'

/** AI Catalog runs (polled) and the mutation behind every catalog action. A call without a path creates a run. */
export function useCatalogRuns({ enabled, creating, onCreated, onDone }) {
  const qc = useQueryClient()
  const { data, error, refetch } = useQuery({
    queryKey: ['catalog'],
    queryFn: () => catalog(),
    enabled,
    refetchInterval: creating ? false : 5000,
  })
  const mutation = useMutation({
    mutationFn: ({ path, body }) => catalog(path, body),
    onSuccess: (result, { path }) => {
      if (!path) onCreated(result.id)
      onDone()
      for (const key of ['catalog', 'file', 'files', 'counts', 'tags', 'categories', 'proposals', 'moments', 'pending-proposals'])
        qc.invalidateQueries({ queryKey: [key] })
    },
    onError: (e) => {
      toast.error(e.message)
      if (e.status === 409) qc.invalidateQueries({ queryKey: ['catalog'] })
    },
  })
  return { data, error, refetch, mutation }
}
