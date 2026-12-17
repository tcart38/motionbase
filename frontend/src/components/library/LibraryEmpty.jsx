import { Link } from 'react-router-dom'
import { RiFilmLine, RiFolderOpenLine, RiSearchLine, RiAddCircleLine } from '@remixicon/react'
import { Button } from '@/components/ui/button.jsx'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty.jsx'

export default function LibraryEmpty({ filtersActive, folder, libraryEmpty, onClear }) {
  if (filtersActive) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><RiSearchLine /></EmptyMedia>
          <EmptyTitle>No files match</EmptyTitle>
          <EmptyDescription>Nothing fits the current search and filters.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent><Button variant="outline" onClick={onClear}>Clear filters</Button></EmptyContent>
      </Empty>
    )
  }
  if (folder) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><RiFolderOpenLine /></EmptyMedia>
          <EmptyTitle>{folder === 'none' ? 'Everything is filed' : 'This folder is empty'}</EmptyTitle>
          <EmptyDescription>
            {folder === 'none'
              ? 'Every file lives in a folder.'
              : 'Drag media from the library onto this folder in the sidebar, or select files and use Move.'}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><RiFilmLine /></EmptyMedia>
        <EmptyTitle>{libraryEmpty ? 'Your library is empty' : 'Nothing here yet'}</EmptyTitle>
        <EmptyDescription>Upload files, import from a URL, or drop media into the watched folder and scan.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button render={<Link to="/add-media" />}><RiAddCircleLine data-icon="inline-start" /> Add media</Button>
      </EmptyContent>
    </Empty>
  )
}
