// A draft is a paused run created by an agent whose pause reason starts with "Draft: ". Only an admin's Resume starts it.
export const isDraft = (run) => run?.state === 'paused' && !!run.pause_reason?.startsWith('Draft: ')

/** Who created the draft, from "Draft: created by NAME. Review the selection, ...". */
export const draftCreator = (run) => run.pause_reason?.match(/^Draft: created by (.+)\. Review the selection, then Resume to approve inference\.$/)?.[1] ?? 'an agent'
