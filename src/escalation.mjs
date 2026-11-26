export const escalationDefaults = {
  escalationPersonAction: 'transfer', escalationUrgentAction: 'callback',
  escalationComplaintAction: 'callback', escalationUnansweredAction: 'callback',
  unansweredQuestionLimit: 2,
};

export const escalationFields = {
  person: 'escalationPersonAction', urgent: 'escalationUrgentAction',
  complaint: 'escalationComplaintAction', unanswered: 'escalationUnansweredAction',
};
export const escalationActions = ['transfer', 'urgent_alert', 'callback'];
export const escalationLabels = {person:'Caller asked for a person', urgent:'Urgent request', complaint:'Existing customer complaint', unanswered:'Repeated unanswered questions'};

export function hasTransferRoute(profile) {
  return Boolean(profile?.escalationPhone && Object.values(escalationFields).some(field => (profile[field] ?? escalationDefaults[field]) === 'transfer'));
}

// The model identifies the trigger; only the saved agent policy chooses its action.
export function escalationForCall(fields = {}, profile = {}) {
  const trigger = typeof fields.escalation_trigger === 'string' ? fields.escalation_trigger.trim().toLowerCase() : '';
  const field = Object.hasOwn(escalationFields, trigger) ? escalationFields[trigger] : '';
  if (!field) return null;
  if (trigger === 'unanswered') {
    const count = typeof fields.unanswered_question_count === 'string' && /^\d{1,2}$/.test(fields.unanswered_question_count) ? Number(fields.unanswered_question_count) : 0;
    const limit = profile.unansweredQuestionLimit ?? escalationDefaults.unansweredQuestionLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5 || count < limit) return null;
  }
  const action = profile[field] ?? escalationDefaults[field];
  return escalationActions.includes(action) ? {trigger, action, urgent:action === 'urgent_alert'} : null;
}
