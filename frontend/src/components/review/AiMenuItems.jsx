import { RiProhibitedLine, RiSparklingLine } from '@remixicon/react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu.jsx'
import { useAuth } from '@/context/AuthContext.jsx'
import { useAiActions } from '@/hooks/useAi.js'

/** Menu items for one video: tag it now (admins) and never tag it. */
export default function AiMenuItems({ file }) {
  const { isAdmin } = useAuth()
  const ai = useAiActions()
  return (
    <>
      {isAdmin && !file.no_ai && (
        <DropdownMenuItem onClick={() => ai.tag({ file_ids: [file.id] })}><RiSparklingLine /> Tag with AI now</DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={() => ai.neverTag(file, !file.no_ai)}>
        <RiProhibitedLine /> {file.no_ai ? 'Allow AI to tag this' : 'Never tag with AI'}
      </DropdownMenuItem>
    </>
  )
}
