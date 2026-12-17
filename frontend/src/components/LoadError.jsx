import { Button } from '@/components/ui/button.jsx'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty.jsx'

export default function LoadError({ title, error, retry }) {
  return (
    <Empty role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{error.message}</EmptyDescription>
      </EmptyHeader>
      <Button variant="outline" onClick={() => retry()}>Retry</Button>
    </Empty>
  )
}
