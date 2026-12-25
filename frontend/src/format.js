// Display helpers. Dates/money formatting for PO values comes from poChecks.
export { formatDate, formatINR } from '@po-checks'

// Server timestamps (ISO, UTC) -> "15-11-2026, 14:05" in Indian time.
const dt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})
export function formatDateTime(iso) {
  if (!iso) return ''
  const parts = Object.fromEntries(dt.formatToParts(new Date(iso)).map((p) => [p.type, p.value]))
  return `${parts.day}-${parts.month}-${parts.year}, ${parts.hour}:${parts.minute} IST`
}

export const ACTION_LABELS = {
  SUBMIT: 'Submitted for approval',
  RESUBMIT: 'Resubmitted after changes',
  APPROVE: 'Approved',
  REJECT: 'Rejected',
}

// How the PO details were entered (decided by the server).
export const METHOD_LABELS = {
  text_layer: 'Read from the PDF text',
  ocr: 'Read from the PDF by OCR (scanned)',
  manual: 'Entered manually',
}
