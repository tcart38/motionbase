import { cn } from '@/lib/utils.js'

export default function PageHeader({ title, className, leading, children }) {
  return (
    <header className={cn('flex min-w-0 shrink-0 flex-wrap items-center gap-2', className)}>
      {leading}
      <h1 tabIndex={-1} className="min-w-0 text-lg font-semibold leading-tight tracking-tight [overflow-wrap:anywhere]">{title}</h1>
      {children}
    </header>
  )
}
