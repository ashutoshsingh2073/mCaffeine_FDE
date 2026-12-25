// Who may do what with a PO. Every permission rule for POs lives here, and the
// routes call these functions before acting (and again under a row lock when
// changing data). The UI hides buttons for convenience only.
//
// Choice: someone else's PO that you may not see returns 404, not 403. A 403
// would confirm that a PO with that id exists; 404 reveals nothing.

export const EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];

const allow = { ok: true };
const deny = (status, error) => ({ ok: false, status, error });
const NOT_FOUND = deny(404, 'Purchase order not found.');

// po: { created_by, status }   user: { id, isCreator, isApprover }
export function canView(user, po) {
  if (!po) return NOT_FOUND;
  if (po.created_by === user.id) return allow;
  // Approvers see other people's POs once they've been sent for a decision,
  // never their drafts.
  if (user.isApprover && po.status !== 'DRAFT') return allow;
  return NOT_FOUND;
}

export function canEdit(user, po) {
  const view = canView(user, po);
  if (!view.ok) return view;
  if (po.created_by !== user.id) return deny(403, 'Only the person who created this PO can edit it.');
  if (!user.isCreator) return deny(403, 'You need the Creator role to do this.');
  if (!EDITABLE_STATUSES.includes(po.status)) {
    return deny(409, `This PO is ${po.status.toLowerCase()} and can no longer be edited.`);
  }
  return allow;
}
