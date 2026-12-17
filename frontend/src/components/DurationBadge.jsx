export default function DurationBadge({ seconds }) {
  if (!seconds) return null
  return (
    <span className="pointer-events-none absolute bottom-1 right-1 z-20 rounded bg-black/80 px-1 font-mono text-[0.6875rem] text-white">
      {Math.floor(seconds / 60)}:{String(Math.floor(seconds % 60)).padStart(2, '0')}
    </span>
  )
}
