import DurationBadge from '@/components/DurationBadge.jsx'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.jsx'
import React, { memo, useCallback, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  RiCheckboxLine, RiMoreLine, RiPlayFill, RiImageLine, RiFilmLine, RiStarLine, RiStarFill, RiSparklingLine, RiExternalLinkLine,
  RiFolderTransferLine, RiDeleteBinLine, RiCheckDoubleLine, RiStackLine, RiEditLine, RiLayoutGridLine,
} from '@remixicon/react'
import { Badge } from '@/components/ui/badge.jsx'
import { Checkbox } from '@/components/ui/checkbox.jsx'
import { Button } from '@/components/ui/button.jsx'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/ui/context-menu.jsx'
import { cn } from '@/lib/utils.js'
import { thumbnailUrl, streamUrl } from '@/api/client.js'
import { useAuth } from '@/context/AuthContext.jsx'
import UserAvatar from '@/components/UserAvatar.jsx'
import { uploaderLabel } from '@/lib/people.js'

// Tags shown beside "+N", by the width of the card's text block, so badges never wrap or shrink to stubs.
const TAG_FITS = [
  '@min-[7rem]:hidden',
  '@max-[7rem]:hidden @min-[11rem]:hidden',
  '@max-[11rem]:hidden @min-[17rem]:hidden',
  '@max-[17rem]:hidden',
]
const TAG_SLOTS = ['@max-[7rem]:hidden', '@max-[11rem]:hidden', '@max-[17rem]:hidden']

/**
 * One library tile. An <article> whose controls (select, favorite, play) are siblings of the
 * link to the player, so there are no nested interactive elements.
 * - Click opens the player; in selection mode (or with Ctrl/Cmd/Shift) it selects instead.
 * - Hovering a video scrubs it with the mouse position.
 */
function MediaCard({
  file, selectMode, selected, onSelect, onFavoriteToggle, onPlay, onDragStartFiles, onMove, onMarkReviewed, onDelete,
  onRenameGroup, onUngroup,
}) {
  const location = useLocation()
  const { enabled: loginOn } = useAuth()
  const videoRef = useRef(null)
  const latestPctRef = useRef(0)
  const [hovering, setHovering] = useState(false)
  const [scrubPct, setScrubPct] = useState(0)

  const thumb = thumbnailUrl(file)
  const scrubbable = file.file_type === 'video' && !!file.duration
  const recent = file.date_added && Date.now() - Date.parse(file.date_added.replace(' ', 'T') + 'Z') <= 7 * 86400000
  const aiTagged = file.tags?.some((t) => t.source === 'agent')
  const visibleTags = (file.tags ?? []).filter((t) => t.category_name !== 'Aspect Ratio')
  const to = `/player/${file.id}${location.search}`
  const grouped = file.group_id != null && file.group_size > 1
  const label = grouped ? file.group_title || file.filename : file.filename

  const onMouseMove = useCallback((e) => {
    if (!scrubbable) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    latestPctRef.current = pct
    setScrubPct(pct)
    const v = videoRef.current
    if (v && v.readyState >= 1) v.currentTime = pct * file.duration
  }, [scrubbable, file.duration])

  const onLinkClick = (e) => {
    if (selectMode || e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault()
      onSelect(file, { shift: e.shiftKey })
    }
  }

  const actions = (Item, Separator) => (
    <>
      <Item onClick={() => onSelect(file, { shift: false })}><RiCheckboxLine /> {selected ? 'Deselect' : 'Select'}</Item>
      <Item render={<Link to={to} />}><RiExternalLinkLine /> Open</Item>
      {file.file_type === 'video' && onPlay && (
        <Item onClick={() => onPlay(file)}><RiPlayFill /> Play here</Item>
      )}
      <Item onClick={() => onFavoriteToggle(file)}>
        {file.is_favorite ? <RiStarLine /> : <RiStarFill />} {file.is_favorite ? 'Remove favorite' : 'Favorite'}
      </Item>
      <Separator />
      {grouped && onRenameGroup && (
        <Item onClick={() => onRenameGroup(file)}><RiEditLine /> Rename group…</Item>
      )}
      {grouped && onUngroup && (
        <Item onClick={() => onUngroup(file)}><RiLayoutGridLine /> Ungroup</Item>
      )}
      {grouped && (onRenameGroup || onUngroup) && <Separator />}
      <Item onClick={() => onMove(file)}><RiFolderTransferLine /> Move {grouped ? 'group ' : ''}to folder…</Item>
      {!file.reviewed_at && (
        <Item onClick={() => onMarkReviewed(file)}><RiCheckDoubleLine /> Mark reviewed</Item>
      )}
      <Separator />
      <Item variant="destructive" onClick={() => onDelete?.(file)}><RiDeleteBinLine /> Move {grouped ? 'group ' : ''}to Trash</Item>
    </>
  )

  const card = (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <article
            draggable
            onDragStart={(e) => onDragStartFiles(e, file)}
            aria-label={grouped ? `${label}, group of ${file.group_size} clips` : file.filename}
            data-selected={selected || undefined}
            className={cn(
              'group/card relative overflow-hidden rounded-xl bg-card text-card-foreground ring-1 ring-foreground/10 transition-shadow',
              'hover:ring-foreground/25 focus-within:ring-2 focus-within:ring-ring/50',
              selected && 'ring-2 ring-primary'
            )}
          />
        }
      >
        <div
          className="relative aspect-video overflow-hidden bg-muted"
          onMouseEnter={() => { if (scrubbable) { latestPctRef.current = 0; setHovering(true) } }}
          onMouseLeave={() => { setHovering(false); setScrubPct(0) }}
          onMouseMove={onMouseMove}
        >
          {thumb ? (
            <img
              src={thumb}
              alt=""
              loading="lazy"
              draggable={false}
              className={cn('size-full object-cover transition-opacity', hovering && 'opacity-0')}
            />
          ) : (
            <div className="flex size-full items-center justify-center text-muted-foreground">
              {file.file_type === 'video' ? <RiFilmLine className="size-8" /> : <RiImageLine className="size-8" />}
            </div>
          )}

          {hovering && scrubbable && (
            <video
              ref={videoRef}
              src={streamUrl(file.id)}
              className="absolute inset-0 size-full object-cover"
              muted
              playsInline
              preload="metadata"
              onLoadedMetadata={() => { if (videoRef.current) videoRef.current.currentTime = latestPctRef.current * file.duration }}
            />
          )}
          {hovering && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px] bg-black/30">
              <div className="h-full bg-primary" style={{ width: `${scrubPct * 100}%` }} />
            </div>
          )}

          {/* Stretched link to the player */}
          <Link
            to={to}
            onClick={onLinkClick}
            draggable={false}
            aria-label={`${selectMode ? 'Select' : 'Open'} ${label}`}
            className="absolute inset-0 z-10 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />

          {/* Overlay controls: siblings of the link, above it */}
          <div className={cn(
            'absolute left-1.5 top-1.5 z-20 flex items-center gap-1',
            !selectMode && !selected && 'pointer-coarse:hidden pointer-events-none opacity-0 transition-opacity group-hover/card:pointer-events-auto group-focus-within/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:opacity-100'
          )}>
            <Checkbox
              checked={!!selected}
              onCheckedChange={() => onSelect(file, { shift: false })}
              onClick={(e) => { if (e.shiftKey) { e.preventDefault(); onSelect(file, { shift: true }) } }}
              aria-label={`Select ${label}`}
              className="bg-background/80 backdrop-blur-sm"
            />
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => onFavoriteToggle(file)}
            aria-label={file.is_favorite ? 'Remove from favorites' : 'Add to favorites'}
            aria-pressed={!!file.is_favorite}
            className={cn(
              'pointer-coarse:hidden absolute right-1.5 top-1.5 z-20 rounded-full bg-black/45 text-white hover:bg-black/65 hover:text-white',
              !file.is_favorite && 'pointer-events-none opacity-0 transition-opacity group-hover/card:pointer-events-auto group-hover/card:opacity-100 focus-visible:opacity-100'
            )}
          >
            {file.is_favorite ? <RiStarFill className="text-warning" /> : <RiStarLine />}
          </Button>

          {!selectMode && file.file_type === 'video' && onPlay && (
            <Button
              variant="ghost"
              size="icon-lg"
              onClick={() => onPlay(file)}
              aria-label={`Play ${label} in place`}
              className="pointer-coarse:hidden pointer-events-none group-hover/card:pointer-events-auto absolute inset-0 z-20 m-auto rounded-full bg-black/55 text-white opacity-0 transition-opacity hover:bg-black/75 hover:text-white group-hover/card:opacity-100 focus-visible:opacity-100"
            >
              <RiPlayFill />
            </Button>
          )}

          {grouped && (
            <Badge className="pointer-events-none absolute bottom-1.5 left-1.5 z-20 bg-black/70 text-white" data-testid="group-badge">
              <RiStackLine /> {file.group_size} clips
            </Badge>
          )}

          <DurationBadge seconds={file.duration} />

          {file.is_missing ? (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/60">
              <span className="text-xs font-medium text-white">Missing</span>
            </div>
          ) : null}
        </div>

        <div className="@container space-y-1.5 p-2.5">
          <div className="flex items-center gap-1">
            {recent && <span className="size-1.5 shrink-0 rounded-full bg-primary" role="img" aria-label="Added in the last week" title="Added in the last week" />}
            <p className="min-w-0 flex-1 truncate text-xs font-medium" title={grouped ? `${label} (${file.group_size} clips)` : file.filename}>{label}</p>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="icon-lg" className="hidden pointer-coarse:inline-flex" aria-label={`Actions for ${label}`} />}>
                <RiMoreLine />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">{actions(DropdownMenuItem, DropdownMenuSeparator)}</DropdownMenuContent>
            </DropdownMenu>
          </div>
          {loginOn || file.uploader ? (
            <p className="flex h-5 items-center gap-1 truncate text-[0.6875rem] text-muted-foreground" data-testid="uploader"
              title={file.uploader ? `Added by ${file.uploader.display_name}` : uploaderLabel(file) ?? 'Uploader unknown'}>
              {file.uploader ? <UserAvatar name={file.uploader.display_name} size="sm" /> : null}
              <span className="truncate">{uploaderLabel(file) ?? 'Unknown'}</span>
            </p>
          ) : (
            // Login off: keep the line's height only if some other card in the grid names an uploader.
            <div aria-hidden className="hidden h-5 [.grid:has([data-testid=uploader])_&]:block" />
          )}
          {/* Always one line, even with no tags, so every card is the same height. */}
          <div className="flex h-5 gap-1 overflow-hidden" data-testid="card-tags">
            {aiTagged && (
              <Badge variant="secondary" title="Tagged by an AI agent" className="text-primary">
                <RiSparklingLine /> <span className="@max-[7rem]:sr-only">AI</span>
              </Badge>
            )}
            {visibleTags.slice(0, 3).map((t, i) => (
              <Badge key={t.id} className={cn('min-w-0 max-w-max flex-1', TAG_SLOTS[i])} variant={t.source === 'agent' ? 'outline' : 'secondary'}>
                <span className="truncate" title={t.name}>{t.name}</span>
              </Badge>
            ))}
            {TAG_FITS.map((fit, shown) => visibleTags.length > shown && (
              <Badge key={fit} variant="ghost" className={cn('text-muted-foreground', fit)} title={visibleTags.slice(shown).map((t) => t.name).join(', ')}>
                +{visibleTags.length - shown}
              </Badge>
            ))}
          </div>
        </div>
      </ContextMenuTrigger>

      <ContextMenuContent>
        {actions(ContextMenuItem, ContextMenuSeparator)}
      </ContextMenuContent>
    </ContextMenu>
  )

  // Off-screen cards skip layout and paint but stay in the DOM (selection, drag and keys are unaffected). The padding keeps rings from being clipped.
  const lazy = '-m-1 p-1 [content-visibility:auto] [contain-intrinsic-block-size:auto_var(--card-h,14rem)]'
  if (!grouped) return <div className={lazy}>{card}</div>
  // Stacked-card look: two offset layers peek out below and beside the card, into the grid gap (-mb-3) so rows stay even.
  return (
    <div className={`relative ${lazy} -mb-3 pb-3`} data-group={file.group_id}>
      <div aria-hidden className="absolute inset-x-4 bottom-1 top-4 rounded-xl bg-muted ring-1 ring-foreground/15" />
      <div aria-hidden className="absolute inset-x-2 bottom-2 top-2 rounded-xl bg-card ring-1 ring-foreground/20" />
      <div className="relative">{card}</div>
    </div>
  )
}

export default memo(MediaCard)
