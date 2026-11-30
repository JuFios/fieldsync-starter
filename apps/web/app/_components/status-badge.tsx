import { isStatus, statusWord } from '../_lib/rejections';

/** The colours of each ticket status: open is the work ahead, done is green, cancelled steps back. */
const TONE = {
  open: 'bg-sky-50 text-sky-700 ring-sky-600/15',
  in_progress: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  done: 'bg-emerald-50 text-emerald-700 ring-emerald-600/15',
  cancelled: 'bg-zinc-100 text-zinc-600 ring-zinc-500/15',
} as const;

const DOT = {
  open: 'bg-sky-500',
  in_progress: 'bg-amber-500',
  done: 'bg-emerald-500',
  cancelled: 'bg-zinc-400',
} as const;

/** A ticket's status as a small coloured pill, in the user's words (an unknown status as it is). */
export function StatusBadge({ status }: { status: unknown }) {
  const tone = isStatus(status) ? TONE[status] : TONE.cancelled;
  const dot = isStatus(status) ? DOT[status] : DOT.cancelled;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${tone}`}
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${dot}`} />
      {statusWord(status)}
    </span>
  );
}
