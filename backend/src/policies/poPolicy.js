// Who may do what with a PO. Every permission rule for POs lives here. The
// routes call these before acting, and again inside the database transaction
// (row lock / conditional UPDATE) so a concurrent change can't slip between
// the check and the write. The UI hides buttons for convenience only.
//
// 404 vs 403:
// - A PO you may not SEE returns 404, never 403: a 403 would confirm that a
//   PO with that id exists. (Creators: other people's POs. Approvers: other
//   people's drafts.)
// - A PO you can see, but may not act on, returns 403 (wrong person/role) or
//   409 (wrong status).

export const EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];
export const SUBMITTABLE_STATUSES = ['DRAFT', 'REJECTED'];

const allow = { ok: true };
const deny = (status, error) => ({ ok: false, status, error });
const NOT_FOUND = deny(404, 'Purchase order not found.');

// po: { created_by, status }   user: { id, isCreator, isApprover }
export function canView(user, po) {
  if (!po) return NOT_FOUND;
  if (po.created_by === user.id) return allow;
  // Approvers see other people's POs once they've been sent for a decision
  // (SUBMITTED, and afterwards APPROVED/REJECTED), never their drafts.
  if (user.isApprover && po.status !== 'DRAFT') return allow;
  return NOT_FOUND;
}

// Edit contents / replace the PDF.
export function canEdit(user, po) {
  const view = canView(user, po);
  if (!view.ok) return view;
  if (!user.isCreator) return deny(403, 'You need the Creator role to do this.');
  if (po.created_by !== user.id) return deny(403, 'Only the person who created this PO can edit it.');
  if (!EDITABLE_STATUSES.includes(po.status)) {
    return deny(409, `This PO is ${po.status.toLowerCase()} and can no longer be edited.`);
  }
  return allow;
}

// DRAFT -> SUBMITTED, REJECTED -> SUBMITTED (resubmit). Only the creator.
// (The PO's contents must also pass every check; the route runs those on the
// values stored in the database.)
export function canSubmit(user, po) {
  const view = canView(user, po);
  if (!view.ok) return view;
  if (!user.isCreator) return deny(403, 'You need the Creator role to do this.');
  if (po.created_by !== user.id) return deny(403, 'Only the person who created this PO can submit it.');
  if (po.status === 'SUBMITTED') return deny(409, 'This PO has already been submitted and is waiting for a decision.');
  if (po.status === 'APPROVED') return deny(409, 'This PO is approved and final.');
  if (!SUBMITTABLE_STATUSES.includes(po.status)) return deny(409, `A ${po.status.toLowerCase()} PO can't be submitted.`);
  return allow;
}

// SUBMITTED -> APPROVED / REJECTED. Only an Approver who did not create it,
// whatever other roles they have (lead1 can't decide their own POs).
export function canDecide(user, po) {
  if (!user.isApprover) return deny(403, 'Only approvers can approve or reject purchase orders.');
  const view = canView(user, po);
  if (!view.ok) return view;
  if (po.created_by === user.id) return deny(403, "You can't approve or reject a PO you created.");
  if (po.status !== 'SUBMITTED') {
    return deny(409, `This PO is ${po.status.toLowerCase()} and is not waiting for a decision.`);
  }
  return allow;
}
