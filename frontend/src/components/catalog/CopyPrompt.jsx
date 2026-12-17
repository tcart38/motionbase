import { RiFileCopyLine } from '@remixicon/react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button.jsx'
import { copyText } from '@/lib/copy.js'

/** Something to say to an agent, ready to paste into its chat. */
export default function CopyPrompt({ text }) {
  const copy = () =>
    copyText(text).then(
      () => toast.success('Copied. Paste it into your agent chat.'),
      () => toast.error('Could not copy. Select the text instead.'),
    )
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border bg-background py-1 pr-1 pl-3">
      <span className="min-w-0 select-all">{text}</span>
      <Button variant="ghost" size="icon" aria-label={'Copy: ' + text} onClick={copy}>
        <RiFileCopyLine />
      </Button>
    </div>
  )
}
