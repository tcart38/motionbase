import React from 'react'
import { Link } from 'react-router-dom'
import PageHeader from '@/components/PageHeader.jsx'
import { Button } from '@/components/ui/button.jsx'
import { Switch } from '@/components/ui/switch.jsx'
import { Label } from '@/components/ui/label.jsx'
import {
  Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator,
} from '@/components/ui/breadcrumb.jsx'

/** Library title row: folder breadcrumb, item count, Catalog shortcut and the subfolders switch. */
export default function LibraryHeader({ title, folder, folderParts, loading, total, subfolders, onSubfolders, showCatalog, catalogDisabled, onCatalog }) {
  return (
  <div className="flex flex-wrap items-end gap-x-3 gap-y-1">
    <div className="min-w-0">
      {folder && (
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem><BreadcrumbLink render={<Link to="/library" />}>Library</BreadcrumbLink></BreadcrumbItem>
            {folder === 'none' ? (
              <><BreadcrumbSeparator /><BreadcrumbItem><BreadcrumbPage>Unfiled</BreadcrumbPage></BreadcrumbItem></>
            ) : folderParts.map((part, i) => (
              <React.Fragment key={i}>
                <BreadcrumbSeparator />
                <BreadcrumbItem><BreadcrumbPage>{part}</BreadcrumbPage></BreadcrumbItem>
              </React.Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
      )}
      <PageHeader title={title} />
    </div>
    <p className="pb-0.5 text-xs text-muted-foreground" aria-live="polite">
      {loading ? 'Loading…' : `${total.toLocaleString()} ${total === 1 ? 'item' : 'items'}`}
    </p>
    {showCatalog && (
      <Button size="sm" variant="outline" onClick={onCatalog} disabled={catalogDisabled}>
        Catalog filtered videos
      </Button>
    )}
    {folder && folder !== 'none' && (
      <div className="ml-auto flex items-center gap-2 pb-0.5">
        <Switch
          id="subfolders"
          checked={subfolders}
          onCheckedChange={onSubfolders}
        />
        <Label htmlFor="subfolders" className="text-xs">Include subfolders</Label>
      </div>
    )}
  </div>
  )
}
