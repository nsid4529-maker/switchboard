import { createEmailControls } from './email.js';
import { createPrivacy } from './privacy.js';
import { createControls } from './controls.js';
import { createWorkspace } from './workspace.js';
const $ = (selector) => document.querySelector(selector);
const form = $('#agent-form');
const fieldNames = ['name', 'businessName', 'workflow', 'phoneNumber', 'greeting', 'services', 'serviceArea', 'businessHours', 'timezone', 'tone', 'language', 'voiceId', 'responseSpeed', 'interruptionSensitivity', 'knowledgeText', 'knowledgeUrls', 'instructions', 'escalationPhone', 'customerUpdatesEnabled', 'bookingEnabled', 'bookingProvider', 'bookingCalendarId', 'bookingService', 'bookingDuration', 'bookingStart', 'bookingEnd', 'bookingWeekdays', 'bookingLeadHours', 'bookingHorizonDays', 'approvedBookingEnabled', 'workflowGoal', 'smsEnabled', 'ownerAlertNumber', 'warmTransfer', 'escalationPersonAction', 'escalationUrgentAction', 'escalationComplaintAction', 'escalationUnansweredAction', 'unansweredQuestionLimit'];
const bookingDefaults = { escalationPersonAction: 'transfer', escalationUrgentAction: 'callback', escalationComplaintAction: 'callback', escalationUnansweredAction: 'callback', unansweredQuestionLimit: 2, customerUpdatesEnabled: false, warmTransfer: true, smsEnabled: false, bookingEnabled: false, approvedBookingEnabled: false, workflowGoal: '', bookingProvider: 'google', bookingCalendarId: '', bookingService: 'Consultation', bookingDuration: 30, bookingStart: '09:00', bookingEnd: '17:00', bookingWeekdays: '1,2,3,4,5', bookingLeadHours: 24, bookingHorizonDays: 30 };
const numericFields = ['unansweredQuestionLimit', 'responseSpeed', 'interruptionSensitivity', 'bookingDuration', 'bookingLeadHours', 'bookingHorizonDays'];
let calendarStatus = { configured: false, connected: false, redirectUri: '' }, calendars = [], calendarError = '', calendarLoading = false, calendarRequest = 0;
let smsStatus = { configured: false, sender: '', message: '' }, smsLoading = false, smsError = '', smsRequest = 0;
let onboardingDirty = false, workspaceDirty = false;
let dataDisconnectLine = null;
let dataConnection = null, dataConnectionLine = null, dataConnectionRequest = 0, dataConnectionLoading = false, dataConnectionError = '';
let customerUpload = null, customerPreview = null, customerLoad = 0;
let lines = [], currentId = null, calls = [], voices = [], numbers = [];
let status = { configured: false, authenticated: false, authRequired: false, webhookReady: false };
let jobs = [], jobData = null, editingJob = null, jobDirty = false, jobSaving = false, jobsRequest = 0, jobDetailRequest = 0;
let approvedOrders = [], approvalJob = null, approvalDirty = false, approvalSaving = false;
let brainData = null, brainLoading = false, brainError = '', brainRequest = 0, brainDetailRequest = 0;
let editingBrain = null, brainDirty = false, brainSaving = false, brainConflict = false;
let demoData = null, demoRequest = 0, demoLoading = false, demoError = '';
let dirty = false, busy = false, callActive = false, providerHealthy = false, voiceModule;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function line() { return lines.find((item) => item.id === currentId); }
function notify(message, error = false) {
  const notice = $('#notice');
  notice.textContent = message;
  notice.className = error ? 'notice error' : 'notice';
  notice.hidden = !message;
}
async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/login') && !path.startsWith('/api/account/security')) showLogin();
    const error = new Error(result.error || `Request failed (${response.status}). Please try again.`);
    error.status = response.status;
    throw error;
  }
  return result;
}
let loginDismissed = false;
function showLogin(reopen = false) {
  status.authenticated = false;
  $('#security-key').value='';$('#security-codes').value='';
  $('#security-confirm').hidden=true;$('#security-recovery').hidden=true;
  resetDataConnection();
  $('.shell').hidden = true;
  $('#signed-out').hidden = false;
  $('#signed-out-message').textContent = 'Sign in to manage your company’s receptionist, customer records and calendar.';
  $('#reopen-login').hidden = false;
  for (const dialog of document.querySelectorAll('dialog[open]')) if (dialog.id !== 'login-dialog') dialog.close();
  if (reopen) loginDismissed = false;
  if (!loginDismissed && !$('#login-dialog').open) $('#login-dialog').showModal();
}
function showWorkspace() {
  if (!status.authenticated) return;
  loginDismissed = false;
  $('#signed-out').hidden = true;
  $('.shell').hidden = false;
}
function setBusy(value) { busy = value; renderState(); }
function replaceLine(updated) {
  const index = lines.findIndex((item) => item.id === updated.id);
  if (index < 0) lines.push(updated); else lines[index] = updated;
}
function option(value, text) {
  const node = element('option', '', text);
  node.value = value;
  return node;
}
function renderChoices() {
  const current = line();
  const selectedNumber = dirty ? form.elements.phoneNumber.value : current?.phoneNumber || '';
  const selectedVoice = dirty ? form.elements.voiceId.value : current?.voiceId || '';
  const phone = form.elements.phoneNumber;
  phone.replaceChildren(option('', 'No phone number yet'));
  for (const number of numbers) {
    const elsewhere = number.inboundAgentId && number.inboundAgentId !== current?.live?.agentId && number.inboundAgentId !== current?.prepared?.agentId;
    const entry = option(number.phoneNumber, `${number.phoneNumber}${elsewhere ? ' · Already assigned' : ''}`);
    entry.disabled = Boolean(elsewhere);
    phone.append(entry);
  }
  if (selectedNumber && !numbers.some((item) => item.phoneNumber === selectedNumber)) phone.append(option(selectedNumber, `${selectedNumber} · Saved number`));
  phone.value = selectedNumber;
  const voice = form.elements.voiceId;
  voice.replaceChildren(option('', 'Automatic voice'));
  for (const item of voices) voice.append(option(item.voiceId, `${item.name}${item.accent ? ` · ${item.accent}` : ''}`));
  if (selectedVoice && !voices.some((item) => item.voiceId === selectedVoice)) voice.append(option(selectedVoice, `${selectedVoice} · Saved voice`));
  voice.value = selectedVoice;
  $('#number-help').textContent = !status.configured ? 'Connect Retell to choose a number you own.' : numbers.length ? 'Only your Retell numbers are listed. An assigned number cannot be taken over.' : 'No numbers found. Add or import a number in Retell, then check the connection.';
  $('#voice-help').textContent = status.configured ? 'Choose a voice or let the provider select one.' : 'Available voices load when Retell is connected.';
}
function renderLines() {
  const list = $('#line-list');
  list.replaceChildren();
  for (const item of lines) {
    const button = element('button', `line-button${item.id === currentId ? ' selected' : ''}${item.live ? ' has-live' : ''}`);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(item.id === currentId));
    button.disabled = busy || callActive;
    button.append(element('strong', '', item.name), element('small', '', item.demoDataset && item.demoDataset !== 'hvac' ? 'Demo · 500 fictional customers' : item.live ? `${item.live.phoneNumber} · Live` : 'Draft · No live number'));
    button.addEventListener('click', () => selectLine(item.id));
    list.append(button);
  }
  if (!lines.length) list.append(element('p', 'muted', 'Add your first line to get started.'));
}
function renderState() {
  const current = line();
  const locked = busy || callActive || !current;
  $('#agent-fields').disabled = locked;
  $('#add-line').disabled = busy || callActive;
  $('#save-button').disabled = !dirty || locked;
  $('#save-state').textContent = busy ? 'Working…' : dirty ? 'You have unsaved changes' : 'All changes saved';
  $('#line-state').textContent = current?.demoDataset && current.demoDataset !== 'hvac' ? 'Browser demo' : current?.live ? (current.live.revision === current.revision && !dirty ? 'Live' : 'Live · Draft changes') : 'Draft only';
  $('#line-state').classList.toggle('live', Boolean(current?.live));
  $('#revision-label').textContent = current ? `Saved revision ${current.revision}${dirty ? ' · Unsaved edits' : ''}` : 'No line selected';
  $('#test-revision').textContent = current ? `DRAFT ${current.revision}` : 'DRAFT';
  $('#test-description').textContent = current?.demoDataset ? 'Choose a fictional customer in Client brain, then say their reference during this browser conversation.' : 'Try a real conversation in your browser before your customers do.';
  $('#test-call').disabled = !status.configured || dirty || busy || !current;
  $('#test-call').hidden = callActive;
  $('#stop-call').hidden = !callActive;
  $('#preview-prompt').disabled = busy || !current;
  $('#activate').disabled = !status.configured || !status.webhookReady || !current?.phoneNumber || dirty || locked || current.live?.revision === current.revision;
  $('#activate').textContent = current?.live?.revision === current?.revision && current?.live ? 'This revision is live' : 'Activate saved draft';
  $('#activate-description').textContent = current?.live ? `Revision ${current.live.revision} is published on ${current.live.phoneNumber}. Check Routing & alerts for pause status.` : 'Connect an owned phone number.';
  $('#activate-help').textContent = dirty ? 'Save your changes before testing or activating.' : !status.configured ? 'Connect Retell to activate a phone number.' : !status.webhookReady ? 'Configure a public webhook before activating.' : !current?.phoneNumber ? 'Select a phone number and save the draft first.' : 'Only this line changes when you activate.';
  const previous = current?.previousLive;
  const restorable = previous && Number.isInteger(previous.version) && previous.phoneNumber === current?.live?.phoneNumber && current?.phoneNumber === current?.live?.phoneNumber;
  $('#restore-live').hidden = !current?.live;
  $('#restore-help').hidden = !current?.live;
  $('#restore-live').disabled = locked || dirty || !status.configured || !status.webhookReady || !restorable;
  $('#restore-help').textContent = dirty ? 'Save your draft before restoring a live version.' : restorable ? `Restore revision ${previous.revision}. Your saved draft stays at revision ${current.revision}.` : 'No compatible previous live version is available yet.';
  if (!callActive) $('#voice-status').textContent = !status.configured ? 'Connect Retell to try a real voice conversation.' : dirty ? 'Save your changes to test this version.' : 'Microphone required · Provider usage charges apply';
  $('#saved-dot').classList.toggle('done', Boolean(current && !dirty));
  $('#active-dot').classList.toggle('done', Boolean(current?.live));
  $('#setup-banner').hidden = status.configured;
  $('#provider-state').textContent = status.configured ? (providerHealthy ? 'Connected' : 'Key configured') : 'Not connected';
  $('#provider-state').classList.toggle('live', providerHealthy);
  $('#sidebar-status').textContent = status.configured ? (providerHealthy ? 'Voice provider connected' : 'Voice key configured') : 'Voice provider not connected';
  $('#sidebar-dot').classList.toggle('connected', providerHealthy);
  $('#webhook-state').textContent = status.webhookReady ? `Webhook ready: ${status.webhookUrl}` : 'Public HTTPS webhook not configured yet.';
  $('#logout').hidden = !status.authRequired;
  $('#logout').disabled = busy || callActive;
  $('#refresh-connection').disabled = busy || callActive;
  form.elements.phoneNumber.disabled = locked || !status.configured;
  form.elements.voiceId.disabled = locked || !status.configured;
  renderWorkflowState();
  renderCalendarState();
  renderSmsState();
  renderDataConnectionState();
  renderBrainState();
  renderDemoState();
  for (const key of ['phoneNumber', 'smsEnabled', 'ownerAlertNumber', 'escalationPhone', 'bookingEnabled', 'approvedBookingEnabled']) {
    form.elements[key].disabled = locked || Boolean(current?.demoDataset && (current.demoDataset !== 'hvac' || !['phoneNumber','smsEnabled','bookingEnabled'].includes(key))) || (key === 'phoneNumber' && !status.configured);
  }
  if (current?.demoDataset && current.demoDataset !== 'hvac') {
    $('#activate-help').textContent = 'This independent demo uses browser practice and fictional records. Open Client brain for scenario cards.';
    $('#number-help').textContent = 'Fictional company demos are available in the browser voice test.';
  }
  form.elements.customerUpdatesEnabled.disabled = locked || current?.demoDataset !== 'hvac';
  $('#companies-nav').hidden = status.role !== 'admin';
  $('#operator-voice-setup').hidden = status.role === 'company';
  if (status.role === 'company') {
    form.elements.phoneNumber.disabled = true;
    $('#test-call').disabled = true; $('#activate').disabled = true; $('#restore-live').hidden = true; $('#restore-help').hidden = true;
    $('#test-description').textContent = 'Your operator tests your saved agent with you before launch.';
    $('#voice-status').textContent = 'Voice testing and activation are handled by your operator.';
    $('#activate-help').textContent = 'Save your draft, then ask your operator to review and activate it.';
    $('#number-help').textContent = 'Your operator assigns this company’s receiving number after testing.';
    $('#sms-setup').hidden = true;
  }
  $('#onboarding-fields').disabled = locked;
  renderLines();
}
function fillForm() {
  const current = line();
  dirty = false;
  renderChoices();
  renderCalendarChoices();
  for (const key of fieldNames) {
    const value = current?.[key] ?? bookingDefaults[key] ?? (key === 'workflow' ? 'service_enquiry' : '');
    if (['customerUpdatesEnabled', 'bookingEnabled', 'approvedBookingEnabled', 'smsEnabled', 'warmTransfer'].includes(key)) form.elements[key].checked = Boolean(value);
    else form.elements[key].value = value;
  }
  renderIntakeFields(current?.intakeFields || []);
  renderRanges();
  renderState();
}
function renderRanges() {
  $('#response-speed-value').value = Number(form.elements.responseSpeed.value).toFixed(1);
  $('#interruption-value').value = Number(form.elements.interruptionSensitivity.value).toFixed(1);
}
function formValues() {
  const values = {};
  for (const key of fieldNames) values[key] = ['customerUpdatesEnabled', 'bookingEnabled', 'approvedBookingEnabled', 'smsEnabled', 'warmTransfer'].includes(key) ? form.elements[key].checked : numericFields.includes(key) ? Number(form.elements[key].value) : form.elements[key].value;
  values.intakeFields = intakeValues();
  return values;
}
function intakeValues() {
  return Array.from($('#intake-field-list').children, row => ({ key: row.dataset.key, label: row.querySelector('[data-intake-label]').value.trim(), question: row.querySelector('[data-intake-question]').value.trim(), required: row.querySelector('[data-intake-required]').checked }));
}
function renderWorkflowState() {
  const custom = form.elements.workflow.value === 'custom_workflow';
  $('#workflow-builder').hidden = !custom;
  $('#workflow-fields').disabled = busy || callActive || !line() || !custom;
  form.elements.workflowGoal.required = custom;
  $('#add-intake-field').disabled = $('#intake-field-list').childElementCount >= 12;
  const intake = intakeValues();
  const actions = [form.elements.bookingEnabled.checked ? 'Standard appointments' : '', form.elements.approvedBookingEnabled.checked ? 'Approved job bookings' : ''].filter(Boolean);
  $('#workflow-steps').replaceChildren(...['Answer approved FAQs', `${intake.length} ${intake.length === 1 ? 'detail' : 'details'} · ${intake.filter(field => field.required).length} required for booking`, actions.length ? actions.join(' + ') : 'Capture a request for the team', form.elements.escalationPhone.value.trim() ? 'Transfer with caller agreement' : 'Take a message when help is needed'].map(text => element('span', '', text)));
}
function renderIntakeFields(fields) {
  const list = $('#intake-field-list'); list.replaceChildren();
  for (const field of fields) {
    const row = element('div', 'intake-field'); row.dataset.key = field.key;
    const heading = element('div', 'field-grid');
    const label = element('label', '', 'Detail name');
    const input = element('input'); input.value = field.label; input.maxLength = 80; input.required = true; input.dataset.intakeLabel = '';
    label.append(input);
    const remove = element('button', 'icon-button', 'Remove'); remove.type = 'button'; remove.setAttribute('aria-label', `Remove ${field.label || 'question'}`);
    remove.addEventListener('click', () => { row.remove(); dirty = true; renderState(); });
    heading.append(label, remove);
    const question = element('label', '', 'How should the agent ask?');
    const questionInput = element('input'); questionInput.value = field.question; questionInput.maxLength = 300; questionInput.required = true; questionInput.dataset.intakeQuestion = '';
    question.append(questionInput);
    const required = element('label', 'booking-toggle');
    const check = element('input'); check.type = 'checkbox'; check.checked = Boolean(field.required); check.dataset.intakeRequired = '';
    required.append(check, element('span', '', 'Required before booking an appointment'));
    row.append(heading, question, required); list.append(row);
  }
  renderWorkflowState();
}
$('#add-intake-field').addEventListener('click', () => {
  const fields = intakeValues();
  if (fields.length >= 12) return;
  fields.push({key:`field_${crypto.randomUUID().replaceAll('-', '').slice(0,12)}`,label:'',question:'',required:false});
  renderIntakeFields(fields); dirty = true; renderState();
  $('#intake-field-list').lastElementChild.querySelector('input').focus();
});
$('#removals-template').addEventListener('click', () => {
  if (intakeValues().length && !window.confirm('Replace these intake questions with the editable removals example?')) return;
  form.elements.workflowGoal.value = 'Answer the customer’s questions, understand the proposed move, then offer the configured survey or approved-job booking when appropriate. Pass unclear or unquoted work to the team.';
  renderIntakeFields([
    {key:'origin',label:'Collection postcode',question:'Where are you moving from?',required:true},
    {key:'destination',label:'Delivery postcode',question:'Where are you moving to?',required:true},
    {key:'move_date',label:'Requested moving date',question:'When are you hoping to move, and is that date flexible?',required:true},
    {key:'property',label:'Property details',question:'What type and size of property is at each end?',required:false},
    {key:'access',label:'Access and parking',question:'Is there anything we should know about stairs, lifts or parking at either address?',required:false},
    {key:'items',label:'Items and extra requirements',question:'Are there bulky or fragile items, or packing and storage needs to discuss?',required:false},
  ]);
  dirty = true; renderState();
});
function confirmDiscard() {
  return emailControls.confirmDiscard() && controls.confirmDiscard() && (!workspaceDirty || window.confirm('Discard unsaved workspace changes?')) && (!onboardingDirty || window.confirm('Discard unsaved business details?')) && (!dirty || window.confirm('Discard the unsaved changes to this line?')) && (!brainDirty || window.confirm('Discard the unsaved client note?'));
}
async function selectLine(id) {
  if (id === currentId || busy || callActive || !confirmDiscard()) return;
  currentId = id;
  resetDataConnection();
  onboardingDirty = false;
  notify('');
  resetBrain();
  jobDetailRequest++;
  calls = []; jobs = []; jobData = null;
  fillForm();
  renderCalls(); renderJobs();
  await Promise.all([loadDataConnection(), loadCalendar(), loadCalls(), loadJobs(), ...($('#brain-view').hidden ? [] : [loadBrain(), loadDemo(), loadCustomers()])]);
  fillOnboarding();
  workspaceDirty=false;
  if(!$('#workspace-view').hidden)await customerWorkspace.load();
  if(!$('#controls-view').hidden)await controls.load(false);
  if(!$('#privacy-view').hidden)await privacyControls.load();
  if(!$('#email-view').hidden)await emailControls.load();
}
function showView(view) {
  if (busy || callActive) return;
  if(status.enrollmentRequired && view!=='security'){notify('Set up your authenticator before accessing company data.',true);return;}
  if(!$('#email-view').hidden && view!=='email' && !emailControls.confirmDiscard())return;
  if(!$('#controls-view').hidden && view!=='controls' && !controls.confirmDiscard())return;
  if (!$('#workspace-view').hidden && view !== 'workspace' && workspaceDirty) { if (!window.confirm('Discard unsaved workspace changes?')) return; workspaceDirty=false; }
  if (view === 'companies' && status.role !== 'admin') return;
  if (!$('#onboarding-view').hidden && view!=='onboarding' && onboardingDirty) {
    if (!window.confirm('Discard unsaved business details?')) return;
    onboardingDirty=false;
  }
  if ($('#brain-entry-dialog').open && !closeBrainEditor()) return;
  jobDetailRequest++;
  for (const name of ['studio', 'brain', 'jobs', 'inbox', 'connection', 'onboarding', 'companies', 'security', 'workspace', 'controls', 'privacy', 'email']) {
    $(`#${name}-view`).hidden = name !== view;
    $(`#${name}-nav`).classList.toggle('active', name === view);
    if (name === view) $(`#${name}-nav`).setAttribute('aria-current', 'page');
    else $(`#${name}-nav`).removeAttribute('aria-current');
  }
  $('#breadcrumb-current').textContent = { email:'Requested emails', privacy:'Data privacy', controls:'Routing & alerts', workspace:'Customers & requests', security:'Account security', onboarding:'Getting started', companies:'Companies', studio: 'Agent studio', brain: 'Client brain', jobs: 'Enquiries', inbox: 'Call inbox', connection: 'Connection' }[view];
  if(view==='workspace') customerWorkspace.load();
  if(view==='email') emailControls.load().catch(error=>notify(error.message,true));
  if(view==='controls') controls.load();
  if(view==='privacy') privacyControls.load();
  if (view === 'brain') { $('#brain-customer-slot').append($('#customer-panel')); $('#customer-search').hidden=false; loadBrain(); loadDemo(); loadCustomers(); }
  if (view === 'connection') loadDataConnection();
  if (view === 'inbox') loadCalls();
  if (view === 'jobs') loadJobs();
  if (view === 'onboarding') fillOnboarding();
  if (view === 'companies') loadCompanies();
  if (view === 'security') loadSecurity();
}
function formatDate(value) {
  if (!value) return 'Time not available';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Time not available' : new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
function brainWriteLocked() { return busy || callActive || dirty || brainLoading || Boolean(brainError) || !brainData || !line(); }
function renderBrainState() {
  const current = line();
  const readLocked = busy || callActive || brainLoading || !current;
  $('#brain-line-title').textContent = current ? `${current.businessName} · ${current.name}` : 'Select a client line.';
  $('#brain-note-count').textContent = brainData?.counts.entries ?? '—';
  $('#brain-approved-count').textContent = brainData?.counts.approvedForCallers ?? '—';
  $('#brain-pending-count').textContent = brainData?.counts.pending ?? '—';
  $('#brain-versions').textContent = current ? `Saved brain v${Math.max(current.brainRevision || 0, brainData?.revision || 0)} · ${current.demoDataset && current.demoDataset !== 'hvac' ? current.prepared?.revision === current.revision ? 'Ready for browser voice test' : 'Prepared when you start a voice test' : current.live ? `Live brain v${brainData?.liveRevision ?? current.live.brainRevision ?? 0}` : 'Not live'}` : 'No line selected';
  $('#brain-activation-help').textContent = current?.demoDataset && current.demoDataset !== 'hvac' ? 'Saved notes are used when you start the next browser voice test. This fictional demo has no telephone number.' : 'Saving a note never changes a live phone agent. Test and activate the saved draft in Agent studio.';
  $('#brain-loading').hidden = !brainLoading;
  $('#brain-notes').setAttribute('aria-busy', String(brainLoading));
  $('#brain-error').hidden = !brainError;
  $('#brain-error').textContent = brainError ? `${brainError} ${brainData ? 'Previously loaded notes are shown. ' : ''}Refresh before editing.` : '';
  $('#brain-write-help').hidden = !dirty;
  $('#brain-write-help').textContent = dirty ? 'Save your changes in Agent studio before adding, changing or dismissing brain items. Your agent edits are still there.' : '';
  $('#brain-add').disabled = brainWriteLocked();
  for (const node of document.querySelectorAll('[data-brain-write]')) node.disabled = brainWriteLocked();
  for (const node of document.querySelectorAll('#brain-search-form button, #brain-query, #brain-refresh, #brain-export')) node.disabled = readLocked;
  $('#brain-entry-fields').disabled = busy || callActive || brainSaving;
  $('#brain-entry-save').disabled = brainWriteLocked() || brainSaving || brainConflict || !editingBrain;
  $('#brain-entry-save').textContent = brainSaving ? 'Saving…' : 'Save note';
  $('#brain-entry-load-warning').hidden = !brainError;
  $('#brain-retry-load').disabled = readLocked;
  for (const id of ['brain-entry-close', 'brain-entry-cancel', 'brain-reload-entry']) $(`#${id}`).disabled = busy || brainSaving;
  const entryForm = $('#brain-entry-form');
  $('#brain-entry-effect').textContent = entryForm.elements.status.value === 'archived' ? 'Excluded from the saved agent. Test and activate the draft to remove it from future live calls.' : entryForm.elements.audience.value === 'team' ? 'This note stays in the operator workspace, even when approved. It is never sent to the voice provider.' : entryForm.elements.status.value === 'approved' ? 'You confirm this information is checked and suitable for callers. Test the saved draft, then activate it to update the live phone agent.' : 'Draft notes are excluded from voice tests and live calls. Select Approved only after checking this information.';
}
function resetBrain() {
  brainRequest++; brainDetailRequest++;
  demoRequest++; demoData = null; demoLoading = false; demoError = '';
  $('#demo-customer-id').value = ''; renderDemo();
  brainData = null; brainLoading = false; brainError = '';
  editingBrain = null; brainDirty = false; brainConflict = false;
  $('#brain-entry-dialog').close();
  $('#brain-entry-form').reset(); $('#brain-history').replaceChildren();
  $('#brain-entry-context').textContent = ''; $('#brain-entry-provenance').textContent = '';
  $('#brain-query').value = '';
  renderBrain();
}

function renderDemoState() {
  const enabled = Boolean(line()?.demoDataset);
  $('#demo-intro').textContent = line()?.demoDataset === 'hvac' ? 'Use a fictional HVAC reference on the connected phone line or in a browser voice test. The agent can read the linked property, equipment and job history. When enabled for the phone agent, agreed notes and Google appointments persist here. Browser practice remains read-only; no external customer CRM is connected.' : 'Choose a case, then use its reference in a browser voice test. The agent can explain the record and save an agreed demo request. No real company systems are connected.';
  $('#demo-workspace').hidden = !enabled;
  const prefix = 'HVAC';
  $('#demo-customer-id').placeholder = `${prefix}-DEMO-0001`;
  $('#demo-id-help').textContent = `References run from ${prefix}-DEMO-0001 to ${prefix}-DEMO-0500. One fictional customer per voice call.`;
  $('#demo-status').textContent = demoLoading ? 'Loading fictional customer data…' : demoError || '';
  $('#demo-status').classList.toggle('form-error', Boolean(demoError));
  $('#demo-workspace').setAttribute('aria-busy', String(demoLoading));
  for (const node of document.querySelectorAll('#demo-search-form input, #demo-search-form button, #demo-refresh, [data-demo-customer]')) node.disabled = !enabled || demoLoading || busy || callActive;
  $('#demo-voice').disabled = !enabled || busy || callActive;
}
function demoFacts(value) {
  if (value === null || typeof value !== 'object') return element('span', '', value === null ? 'Not specified' : String(value).replaceAll('_', ' '));
  if (Array.isArray(value)) {
    const list = element('ol', 'demo-facts-list');
    for (const item of value) { const row = element('li'); row.append(demoFacts(item)); list.append(row); }
    if (!value.length) list.append(element('li', '', 'None in this fixture'));
    return list;
  }
  const list = element('dl', 'demo-facts');
  for (const [key, item] of Object.entries(value)) {
    const term = key.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
    const detail = element('dd');
    detail.append(/Pence$/.test(key) && Number.isSafeInteger(item) ? element('span', '', money(item)) : demoFacts(item));
    list.append(element('dt', '', term.replace(/ Pence$/, ' (£)')), detail);
  }
  return list;
}
function renderDemo() {
  const scenarios = $('#demo-scenarios'), customer = $('#demo-customer'), receipts = $('#demo-receipts');
  scenarios.replaceChildren(); customer.replaceChildren(); receipts.replaceChildren();
  const counts = demoData?.counts;
  $('#demo-counts').textContent = demoData ? `${demoData.customerCount.toLocaleString()} fictional customers · ${Object.entries(counts).filter(([,n]) => n).map(([key,n]) => `${n.toLocaleString()} ${key === 'history' ? 'history events' : key}`).join(' · ')} · Snapshot ${demoData.asOf}` : '';
  for (const scenario of demoData?.scenarios || []) {
    const card = element('article', 'demo-scenario');
    card.append(element('h3', '', scenario.title), element('code', '', scenario.customerId), element('p', '', `Say: “${scenario.opening}”`));
    const expected = element('details'); expected.append(element('summary', '', 'What to check'), element('p', '', scenario.expected));
    const view = element('button', 'text-button', 'View this customer'); view.type = 'button'; view.dataset.demoCustomer = scenario.customerId;
    view.addEventListener('click', () => { $('#demo-customer-id').value = scenario.customerId; loadDemo(scenario.customerId); });
    card.append(expected, view); scenarios.append(card);
  }
  if (demoData?.customer) {
    const record = demoData.customer;
    customer.append(element('h3', '', `${record.name} · ${record.id}`), element('p', 'field-help', line()?.demoDataset === 'hvac' ? 'Fictional customer with persistent updates and last-checked Google appointments. Original fixture history is preserved.' : 'Frozen fictional record. Recorded requests appear below and do not change this starting snapshot.'));
    for (const [key, value] of Object.entries(record).filter(([key]) => !['name','id','synthetic','email'].includes(key))) {
      const section = element('details', 'demo-record'); section.append(element('summary', '', key.charAt(0).toUpperCase() + key.slice(1)), demoFacts(value)); customer.append(section);
    }
  }
  for (const receipt of demoData?.recentReceipts || []) {
    const item = element('article', 'demo-receipt');
    item.append(element('h3', '', receipt.label), element('p', '', `${receipt.customerId} · ${receipt.reference}`), element('p', '', receipt.outcome.detail), element('small', 'muted', `Simulated request recorded · ${formatDate(receipt.completedAt)}`)); receipts.append(item);
  }
  if (!demoData?.recentReceipts.length) receipts.append(element('p', 'field-help', line()?.demoDataset === 'hvac' ? 'Saved HVAC changes appear under Record updates; Google results appear under Appointments above. Call enquiries remain in the Call inbox.' : 'No demo request has been recorded for this line yet. Ask for an offered action during a voice test and explicitly confirm it.'));
  renderDemoState();
}
async function loadDemo(customerId = $('#demo-customer-id').value.trim().toUpperCase()) {
  const selected = currentId, request = ++demoRequest;
  if (!line()?.demoDataset) { demoData = null; demoError = ''; renderDemo(); return; }
  demoLoading = true; demoError = ''; renderDemoState();
  try {
    const data = await api(`/api/lines/${selected}/demo${customerId ? `?customerId=${encodeURIComponent(customerId)}` : ''}`);
    if (selected !== currentId || request !== demoRequest) return;
    demoData = data; renderDemo();
  } catch (error) {
    if (selected === currentId && request === demoRequest) { demoError = error.message; demoData = null; renderDemo(); }
  } finally { if (selected === currentId && request === demoRequest) { demoLoading = false; renderDemoState(); } }
}
$('#demo-search-form').addEventListener('submit', event => { event.preventDefault(); loadDemo(); });
$('#demo-refresh').addEventListener('click', () => loadDemo());
$('#demo-voice').addEventListener('click', () => { showView('studio'); $('#test-call').focus(); });
function renderBrain() {
  const notes = $('#brain-notes'), observations = $('#brain-observations');
  notes.replaceChildren(); observations.replaceChildren();
  $('#brain-results').textContent = brainData ? `${brainData.entries.length} shown` : '';
  $('#brain-observations-limit').hidden = !brainData?.observationsTruncated;
  for (const entry of brainData?.entries || []) {
    const article = element('article', 'brain-note');
    const heading = element('div', 'brain-note-heading');
    const edit = element('button', 'button quiet', 'Edit note');
    edit.type = 'button'; edit.dataset.brainWrite = ''; edit.setAttribute('aria-label', `Edit ${entry.title}`);
    edit.addEventListener('click', () => openBrainEditor(entry));
    heading.append(element('h3', '', entry.title), edit);
    const tags = element('div', 'brain-tags');
    tags.append(element('span', `pill${entry.status === 'approved' ? ' live' : ''}`, entry.status), element('span', 'pill', entry.audience === 'team' ? 'Team only' : 'Caller'), element('span', 'pill', entry.category));
    const content = element('details', 'brain-note-content');
    content.append(element('summary', '', 'Read note'), element('p', '', entry.content));
    article.append(heading, tags, content, element('p', 'brain-source', `Source: ${entry.source}`), element('small', 'muted', `Note v${entry.revision} · Updated ${formatDate(entry.updatedAt)}`));
    notes.append(article);
  }
  if (!brainData?.entries.length) notes.append(element('p', 'brain-empty', brainData ? 'No notes match this view. Add a note or clear the search.' : 'This client’s notes will appear here.'));
  for (const observation of brainData?.observations || []) {
    const article = element('article', 'brain-observation');
    article.append(element('h3', '', 'Unverified knowledge gap'), element('p', '', observation.content), element('small', 'muted', `Observed ${formatDate(observation.createdAt)}`));
    const actions = element('div', 'brain-actions');
    const review = element('button', 'button quiet', 'Review as a draft'), dismiss = element('button', 'text-button', 'Dismiss');
    review.type = dismiss.type = 'button'; review.dataset.brainWrite = dismiss.dataset.brainWrite = '';
    review.addEventListener('click', () => openBrainEditor(null, observation));
    dismiss.addEventListener('click', () => dismissBrainObservation(observation));
    actions.append(review, dismiss); article.append(actions); observations.append(article);
  }
  if (!brainData?.observations.length) observations.append(element('p', 'brain-empty', brainData ? 'No pending knowledge gaps for this line.' : 'Pending observations will appear here.'));
  renderBrainState();
}
async function loadBrain() {
  const selected = currentId, request = ++brainRequest;
  if (!selected) return false;
  const query = $('#brain-query').value.trim();
  brainLoading = true; renderBrainState();
  try {
    const result = await api(`/api/lines/${encodeURIComponent(selected)}/brain?query=${encodeURIComponent(query)}`);
    if (selected !== currentId || request !== brainRequest) return false;
    brainData = result; brainError = ''; renderBrain();
    return true;
  } catch (error) {
    if (selected === currentId && request === brainRequest) brainError = error.message;
    return false;
  } finally {
    if (selected === currentId && request === brainRequest) { brainLoading = false; renderBrainState(); }
  }
}
function openBrainEditor(entry = null, observation = null) {
  if (brainWriteLocked()) return;
  const editor = $('#brain-entry-form');
  editingBrain = { lineId: currentId, entryId: entry?.id, revision: entry?.revision, observationId: observation?.callId, observationRevision: observation?.revision };
  brainDetailRequest++; brainConflict = false; brainDirty = Boolean(observation);
  editor.reset();
  const values = entry || { title: observation ? 'Knowledge gap to review' : '', category: 'fact', content: observation?.content || '', source: observation ? 'Reviewed call observation' : 'Owner-provided information', audience: 'caller', status: 'draft' };
  for (const key of ['title', 'category', 'content', 'source', 'audience', 'status']) editor.elements[key].value = values[key];
  $('#brain-entry-title').textContent = entry ? 'Edit client note' : observation ? 'Review a knowledge gap' : 'Add a client note';
  $('#brain-entry-context').textContent = `${line().businessName} · ${line().name}${entry ? ` · Note v${entry.revision}` : ' · New draft'}`;
  $('#brain-observation-help').hidden = !observation;
  $('#brain-entry-error').textContent = '';
  $('#brain-reload-entry').hidden = true;
  $('#brain-history-details').hidden = !entry;
  $('#brain-history-details').open = false;
  $('#brain-history').replaceChildren();
  $('#brain-entry-provenance').textContent = entry ? `Created ${formatDate(entry.createdAt)}. Source: ${entry.source}. History contains saved versions; unsaved edits are not included.` : '';
  renderBrainState();
  if (!$('#brain-entry-dialog').open) $('#brain-entry-dialog').showModal();
  editor.elements.title.focus();
}
function closeBrainEditor() {
  if (brainSaving || busy || (brainDirty && !window.confirm('Discard the unsaved client note?'))) return false;
  brainDetailRequest++; editingBrain = null; brainDirty = false; brainConflict = false;
  $('#brain-entry-dialog').close();
  return true;
}
async function loadBrainHistory() {
  const context = editingBrain, request = ++brainDetailRequest;
  if (!context?.entryId || !$('#brain-history-details').open) return;
  const container = $('#brain-history');
  container.replaceChildren(element('p', 'field-help', 'Loading saved history…'));
  try {
    const result = await api(`/api/lines/${encodeURIComponent(context.lineId)}/brain/entries/${encodeURIComponent(context.entryId)}/history`);
    if (context !== editingBrain || request !== brainDetailRequest || context.lineId !== currentId) return;
    container.replaceChildren();
    for (const entry of result.history) {
      const version = element('details', 'brain-history-version');
      version.append(element('summary', '', `v${entry.revision} · ${entry.status} · ${entry.audience === 'team' ? 'Team only' : 'Caller'} · ${formatDate(entry.updatedAt)}`), element('h3', '', entry.title), element('p', '', entry.content), element('p', 'brain-source', `Source: ${entry.source} · Saved by ${entry.actor || 'Workspace operator'}`));
      container.append(version);
    }
    if (!result.history.length) container.append(element('p', 'field-help', 'No saved history is available.'));
  } catch (error) {
    if (context === editingBrain && request === brainDetailRequest) container.replaceChildren(element('p', 'form-error', `History unavailable: ${error.message} Close and reopen this section to retry.`));
  }
}
async function saveBrainEntry(event) {
  event.preventDefault();
  const context = editingBrain, editor = $('#brain-entry-form');
  if (!context || context.lineId !== currentId || brainWriteLocked() || brainSaving || brainConflict || !editor.reportValidity()) return;
  const body = { lineRevision: line().revision, ...Object.fromEntries(new FormData(editor)), ...(context.entryId ? { revision: context.revision } : {}), ...(context.observationId ? { observationId: context.observationId, observationRevision: context.observationRevision } : {}) };
  brainSaving = true; setBusy(true); $('#brain-entry-error').textContent = '';
  try {
    const suffix = context.entryId ? `/${encodeURIComponent(context.entryId)}` : '';
    const result = await api(`/api/lines/${encodeURIComponent(context.lineId)}/brain/entries${suffix}`, context.entryId ? 'PUT' : 'POST', body);
    if (context !== editingBrain || context.lineId !== currentId) return;
    replaceLine(result.line); fillForm();
    brainDirty = false; editingBrain = null; brainDetailRequest++;
    $('#brain-entry-dialog').close();
    const refreshed = await loadBrain();
    notify(refreshed ? 'Client note saved. Test and activate the saved draft to update the phone agent.' : 'Client note saved. The list could not refresh; use Refresh before editing again.', !refreshed);
  } catch (error) {
    if (context === editingBrain && context.lineId === currentId) {
      brainConflict = error.status === 409;
      $('#brain-entry-error').textContent = `${error.message}${brainConflict ? ' Your edits are still here. Reload the latest saved version before saving again.' : ''}`;
      $('#brain-reload-entry').hidden = !brainConflict;
    }
  } finally { brainSaving = false; setBusy(false); }
}
async function reloadBrainEntry() {
  const context = editingBrain;
  if (!context || context.lineId !== currentId || busy || callActive || dirty) return;
  if (brainDirty && !window.confirm('Reload the latest saved version? This discards your unsaved note edits.')) return;
  brainSaving = true; setBusy(true);
  try {
    const [workspace, latest] = await Promise.all([api('/api/lines'), api(`/api/lines/${encodeURIComponent(context.lineId)}/brain`)]);
    if (context !== editingBrain || context.lineId !== currentId) return;
    const updated = workspace.lines.find(item => item.id === context.lineId);
    const entry = context.entryId ? latest.entries.find(item => item.id === context.entryId) : null;
    const observation = context.observationId ? latest.observations.find(item => item.callId === context.observationId) : null;
    if (!updated || (context.entryId && !entry) || (context.observationId && !observation)) throw new Error('This note or review item is no longer available. Your edits have been kept; cancel and refresh the brain to review the current state.');
    replaceLine(updated); fillForm();
    brainRequest++; brainData = latest; brainError = ''; brainLoading = false; $('#brain-query').value = ''; renderBrain();
    brainSaving = false; setBusy(false);
    openBrainEditor(entry, observation);
  } catch (error) { $('#brain-entry-error').textContent = `${error.message} Your unsaved text has not been changed.`; }
  finally { brainSaving = false; setBusy(false); }
}
async function dismissBrainObservation(observation) {
  if (brainWriteLocked()) return;
  const selected = currentId;
  brainSaving = true; setBusy(true);
  try {
    await api(`/api/lines/${encodeURIComponent(selected)}/brain/observations/${encodeURIComponent(observation.callId)}/dismiss`, 'POST', { revision: observation.revision });
    if (selected !== currentId) return;
    const refreshed = await loadBrain();
    notify(refreshed ? 'Observation dismissed. No client note was created.' : 'Observation dismissed. Refresh the brain to see the latest list.', !refreshed);
  } catch (error) { notify(error.message, true); }
  finally { brainSaving = false; setBusy(false); }
}
async function exportBrain() {
  if (busy || callActive || brainLoading || !currentId) return;
  const selected = currentId;
  setBusy(true);
  try {
    const response = await fetch(`/api/lines/${encodeURIComponent(selected)}/brain/export`, { credentials: 'same-origin' });
    if (!response.ok) {
      if (response.status === 401) showLogin();
      const failure = await response.json().catch(() => ({}));
      throw new Error(failure.error || 'The notes could not be exported. Please try again.');
    }
    const url = URL.createObjectURL(await response.blob());
    const link = element('a'); link.href = url; link.download = 'switchboard-client-brain.md';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify('Download requested. The file contains all saved notes, including team-only notes and drafts. Keep it private.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
}
$('#brain-add').addEventListener('click', () => openBrainEditor());
$('#brain-refresh').addEventListener('click', loadBrain);
$('#brain-search-form').addEventListener('submit', event => { event.preventDefault(); if (!busy && !callActive) loadBrain(); });
$('#brain-clear-search').addEventListener('click', () => { $('#brain-query').value = ''; loadBrain(); });
$('#brain-export').addEventListener('click', exportBrain);
$('#brain-entry-form').addEventListener('input', () => { brainDirty = true; renderBrainState(); });
$('#brain-entry-form').addEventListener('change', () => { brainDirty = true; renderBrainState(); });
$('#brain-entry-form').addEventListener('submit', saveBrainEntry);
$('#brain-entry-close').addEventListener('click', closeBrainEditor);
$('#brain-entry-cancel').addEventListener('click', closeBrainEditor);
$('#brain-entry-dialog').addEventListener('cancel', event => { event.preventDefault(); closeBrainEditor(); });
$('#brain-history-details').addEventListener('toggle', loadBrainHistory);
$('#brain-reload-entry').addEventListener('click', reloadBrainEntry);
$('#brain-retry-load').addEventListener('click', loadBrain);
function renderCalls() {
  const container = $('#call-list');
  $('#inbox-count').textContent = String(calls.length);
  $('#call-count').textContent = `${calls.length} call${calls.length === 1 ? '' : 's'}`;
  $('#inbox-line-title').textContent = line()?.name || 'This line’s calls';
  container.replaceChildren();
  if (!calls.length) {
    const empty = element('div', 'empty-state');
    empty.append(element('span', 'empty-icon', '⌁'), element('h3', '', 'Your next conversation starts here.'), element('p', '', 'Completed calls appear here when your voice provider is connected and the public webhook is receiving events.'));
    container.append(empty);
    return;
  }
  for (const call of calls) {
    const button = element('button', 'call-row');
    const details = element('div');
    details.append(element('strong', '', call.fromNumber || 'Browser voice test'), element('p', '', call.summary || 'Waiting for call analysis.'), element('small', '', formatDate(call.startedAt)));
    if (call.handoffNote) details.append(element('small', 'call-sms-label', `Handoff note · ${smsLabel(call.handoffNote.status)}`));
    if (call.ownerAlert) details.append(element('small', 'call-sms-label', `Owner alert · ${smsLabel(call.ownerAlert.status)}`));
    if (call.sms) details.append(element('small', 'call-sms-label', `SMS · ${smsLabel(call.sms.status)}`));
    button.append(details, element('span', 'pill', (call.status || 'Received').replaceAll('_', ' ')));
    button.addEventListener('click', () => openCall(call));
    container.append(button);
  }
}
async function loadCalls() {
  const selected = currentId;
  if (!selected) return;
  try {
    const result = await api(`/api/calls?lineId=${encodeURIComponent(selected)}`);
    if (selected !== currentId) return;
    calls = result.calls || [];
    renderCalls();
  } catch (error) { notify(error.message, true); }
}
function openCall(call) {
  $('#call-meta').textContent = `${call.escalation?.urgent ? 'URGENT · ' : ''}${call.fromNumber || 'Browser voice test'} · ${formatDate(call.startedAt)}`;
  $('#call-summary').textContent = call.summary || 'Call analysis is not available yet.';
  $('#call-transcript').textContent = typeof call.transcript === 'string' ? call.transcript : JSON.stringify(call.transcript || 'Transcript not available.', null, 2);
  const analysis = $('#call-analysis');
  analysis.replaceChildren();
  for (const [key, value] of Object.entries(call.analysis || {})) {
    analysis.append(element('dt', '', key.replaceAll('_', ' ')), element('dd', '', typeof value === 'object' ? JSON.stringify(value) : String(value)));
  }
  if (!analysis.childElementCount) analysis.append(element('dt', '', 'No structured details yet.'));
  const sms = call.sms;
  const note = call.handoffNote;
  $('#call-handoff-status').textContent = note ? `${smsLabel(note.status)}${note.to ? ` · to ${note.to}` : ''}${note.status === 'skipped' ? ` · ${note.reason}` : ''}` : 'No transfer note for this call.';
  $('#call-handoff-body').textContent = note?.body || '';
  $('#call-handoff-body').hidden = !note?.body;
  const alert = call.ownerAlert;
  $('#call-alert-status').textContent = alert ? `${smsLabel(alert.status)}${alert.to ? ` · to ${alert.to}` : ''}` : 'No owner alert configured for the revision that took this call.';
  $('#call-alert-reason').textContent = alert?.reason || '';
  $('#call-alert-body').textContent = alert?.body || '';
  $('#call-alert-body').hidden = !alert?.body;
  $('#call-sms-status').textContent = sms ? smsLabel(sms.status) : 'No SMS recorded for this call.';
  $('#call-sms-reason').textContent = sms?.reason || '';
  $('#call-sms-meta').textContent = sms ? [sms.to ? `To: ${sms.to}` : '', sms.updatedAt ? `Updated: ${formatDate(sms.updatedAt)}` : '', sms.providerId ? `Provider reference: ${sms.providerId}` : ''].filter(Boolean).join(' · ') : '';
  $('#call-sms-body').textContent = sms?.body || '';
  $('#call-sms-body').hidden = !sms?.body;
  $('#call-dialog').showModal();
}
const outcomeLabels = { resolved: 'Resolved by AI', needs_callback: 'Needs callback', spam: 'Spam / wrong number' };
const jobLabels = { new: 'New', contacted: 'Contacted', booked: 'Booked · human confirmed', lost: 'Lost', closed: 'Closed' };
const detailLabels = { caller_name: 'Caller name', callback_number: 'Callback number', postcode: 'Service postcode', request: 'Request', preferred_time: 'Preferred time', missing_details: 'Unclear or missing details' };
function money(pence) { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(pence / 100); }
function extracted(job, key) {
  const value = job.analysis?.custom_analysis_data?.[key];
  return typeof value === 'string' && value.trim() ? value : '';
}
function jobDetailLabels(job) {
  const labels = {...detailLabels};
  for (const field of job.intakeFields || []) labels[`intake_${field.key}`] = field.label;
  return labels;
}
function missingDetails(job) { const labels = jobDetailLabels(job); return (job.readiness?.missing || []).map(key => labels[key] || key.replaceAll('_', ' ')).join(', '); }
function calendarBookingView(booking) {
  const box = element('div', `calendar-booking${booking.status === 'confirmed' ? '' : ' booking-pending'}`);
  box.append(element('strong', '', booking.status === 'confirmed' ? 'Last Google confirmation' : 'Booking result needs review'));
  let slot = `${formatDate(booking.start)} – ${formatDate(booking.end)}`;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: booking.timezone });
    slot = `${formatter.format(new Date(booking.start))} – ${formatter.format(new Date(booking.end))}`;
  } catch { /* A missing or malformed slot remains visibly unavailable. */ }
  box.append(element('p', '', `${booking.service || 'Appointment'} · ${slot}${booking.timezone ? ` (${booking.timezone})` : ''}`));
  if (booking.eventId) box.append(element('small', '', `Calendar reference: ${booking.eventId}`));
  box.append(element('p', '', booking.status === 'confirmed' ? 'The calendar confirmed this appointment when it was booked. Later changes or cancellations in Google are not synced here yet. Check the calendar before creating another appointment. This is separate from your manual enquiry status.' : 'The booking request may have reached Google. Check the calendar reference before retrying or creating another appointment.'));
  return box;
}
function renderJobs() {
  $('#jobs-line-title').textContent = line()?.name || 'This line’s enquiries';
  const metrics = $('#job-metrics');
  metrics.replaceChildren();
  const stats = jobData?.metrics;
  for (const [label, value] of [['Analysed telephone calls', stats?.total ?? 0], ['Need follow-up', stats?.open ?? 0], ['Resolved by AI / spam', stats?.resolved ?? 0], ['Overdue follow-ups', stats?.overdue ?? 0], ['Human-confirmed bookings', stats?.booked ?? 0], ['Recorded booked value · not revenue', money(stats?.bookedValuePence ?? 0)]]) {
    const tile = element('div', 'job-metric');
    tile.append(element('strong', '', String(value)), element('span', '', label));
    metrics.append(tile);
  }
  $('#job-scope').textContent = jobData?.truncated ? `Showing the latest ${jobData.limit} analysed telephone calls for this line. Totals cover only these returned calls.` : 'Totals cover analysed telephone calls for this line, across all statuses. Booked values are entered by your team.';
  const filter = $('#job-filter').value;
  const visible = jobs.filter(job => filter === 'all' || (filter === 'open' ? job.needsFollowUp : filter === 'resolved' ? job.review.status === 'new' && !job.needsFollowUp : job.review.status === filter));
  const list = $('#job-list');
  list.replaceChildren();
  if (!visible.length) {
    const empty = element('div', 'empty-state job-empty');
    empty.append(element('h3', '', jobs.length ? 'Nothing in this view.' : 'Your first enquiry starts with a real call.'), element('p', '', jobs.length ? 'Choose another status to see the rest of this line’s enquiries.' : 'Analysed telephone calls appear here after Retell is connected. Review each call, close resolved FAQs, or assign a follow-up. No sample customers have been added.'));
    list.append(empty);
  }
  for (const job of visible) {
    const row = element('article', 'job-row');
    const text = element('div');
    text.append(element('h3', '', extracted(job, 'caller_name') || job.fromNumber || 'Caller name not captured'), element('p', '', extracted(job, 'request') || job.summary || 'Request needs review'), element('small', '', formatDate(job.startedAt)));
    if (job.escalation?.urgent) text.append(element('p', 'job-warning', 'URGENT · Owner attention requested'));
    if (job.calendarBooking) text.append(calendarBookingView(job.calendarBooking));
    for (const booking of job.approvedBookings || []) text.append(approvedBookingView(booking));
    const missing = missingDetails(job);
    if (missing) text.append(element('p', 'job-warning', `Missing: ${missing}`));
    if (job.ownerAlert) text.append(element('small', '', `Owner alert · ${smsLabel(job.ownerAlert.status)}`));
    text.append(element('small', '', `Responsible: ${job.review.owner || 'Unassigned'}${job.review.dueAt ? ` · Follow-up due ${formatDate(job.review.dueAt)}` : ' · No deadline set'}`));
    if (['new', 'contacted'].includes(job.review.status) && job.review.dueAt && new Date(job.review.dueAt).getTime() < Date.now()) text.append(element('p', 'job-warning', 'Overdue — follow-up needs attention'));
    const actions = element('div', 'job-row-actions');
    const button = element('button', 'button quiet', 'Review & follow up');
    button.type = 'button';
    button.addEventListener('click', () => openJob(job, button));
    if (job.outcome && job.review.status === 'new') actions.append(element('span', 'pill', outcomeLabels[job.outcome]));
    actions.append(element('span', 'pill', jobLabels[job.review.status] || job.review.status), button);
    row.append(text, actions); list.append(row);
  }
}
async function loadJobs() {
  const selected = currentId;
  const request = ++jobsRequest;
  if (!selected) return;
  try {
    const result = await api(`/api/jobs?lineId=${encodeURIComponent(selected)}`);
    if (selected !== currentId || request !== jobsRequest) return;
    jobs = result.jobs || []; jobData = result;
    renderJobs();
  } catch (error) { if (selected === currentId && request === jobsRequest) notify(error.message, true); }
}
async function openJob(summary, button) {
  const selected = currentId;
  const request = ++jobDetailRequest;
  button.disabled = true;
  button.textContent = 'Loading enquiry…';
  try {
    const [result, orders] = await Promise.all([api(`/api/jobs/${encodeURIComponent(summary.id)}`), api(`/api/approved-jobs?lineId=${encodeURIComponent(selected)}`)]);
    if (selected !== currentId || request !== jobDetailRequest || result.job.lineId !== selected) return;
    approvedOrders = orders.jobs || [];
    showJobDetails(result.job);
  } catch (error) {
    if (selected === currentId && request === jobDetailRequest) notify(error.message, true);
  } finally { button.disabled = false; button.textContent = 'Review & follow up'; }
}
function showJobDetails(job) {
  editingJob = job; jobDirty = false;
  $('#job-meta').textContent = `${job.escalation?.urgent ? 'URGENT · ' : ''}${job.lineName} · ${job.fromNumber} · ${formatDate(job.startedAt)}`;
  $('#job-summary').textContent = job.summary || 'No call summary available.';
  $('#job-calendar-booking').replaceChildren();
  if (job.calendarBooking) $('#job-calendar-booking').append(calendarBookingView(job.calendarBooking));
  $('#job-approved-bookings').replaceChildren();
  for (const booking of job.approvedBookings || []) $('#job-approved-bookings').append(approvedBookingView(booking));
  renderApprovals();
  const missing = missingDetails(job);
  $('#job-readiness').textContent = missing ? `Follow-up needed to collect: ${missing}.` : 'Core enquiry fields were captured. These are AI-extracted, not verified facts.';
  const details = $('#job-details'); details.replaceChildren();
  for (const [key, label] of Object.entries(jobDetailLabels(job))) details.append(element('dt', '', label), element('dd', '', extracted(job, key) || 'Not captured'));
  $('#job-transcript').textContent = job.transcript || 'Transcript not available.';
  const fields = $('#job-form').elements;
  for (const key of ['status', 'owner', 'notes']) fields[key].value = job.review[key] || '';
  const date = job.review.dueAt ? new Date(job.review.dueAt) : null;
  fields.dueAt.value = date && !Number.isNaN(date.getTime()) ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  fields.value.value = job.review.valuePence === null ? '' : (job.review.valuePence / 100).toFixed(2);
  $('#job-reviewed').textContent = job.review.reviewedAt ? `Last saved by your team: ${formatDate(job.review.reviewedAt)}` : 'Not yet reviewed by your team.';
  $('#job-error').textContent = '';
  $('#job-dialog').showModal();
}
function closeJob() {
  if (jobSaving || approvalSaving || $('#approval-dialog').open || (jobDirty && !window.confirm('Discard your unsaved follow-up changes?'))) return;
  $('#job-dialog').close(); editingJob = null; jobDirty = false;
}
$('#close-job').addEventListener('click', closeJob);
$('#job-dialog').addEventListener('cancel', event => { event.preventDefault(); closeJob(); });
$('#job-form').addEventListener('input', () => { jobDirty = true; });
$('#job-form').addEventListener('change', () => { jobDirty = true; });
$('#job-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!editingJob || jobSaving) return;
  const draft = event.currentTarget;
  if (!draft.reportValidity()) return;
  const fields = draft.elements;
  const rawValue = fields.value.value.trim();
  const valuePence = rawValue ? Number(rawValue.split('.')[0]) * 100 + Number((rawValue.split('.')[1] || '').padEnd(2, '0')) : null;
  if (valuePence !== null && (!/^[0-9]+([.][0-9]{1,2})?$/.test(rawValue) || !Number.isSafeInteger(valuePence) || valuePence > 10000000000)) { $('#job-error').textContent = 'Enter a valid pound amount with no more than two decimal places (maximum £100,000,000).'; return; }
  const due = fields.dueAt.value ? new Date(fields.dueAt.value) : null;
  if (due && Number.isNaN(due.getTime())) { $('#job-error').textContent = 'Enter a valid follow-up date.'; return; }
  const payload = { revision: editingJob.review.revision, status: fields.status.value, owner: fields.owner.value.trim(), dueAt: due ? due.toISOString() : '', notes: fields.notes.value.trim(), valuePence };
  if (payload.status === 'booked' && (!payload.owner || !payload.notes)) { $('#job-error').textContent = 'Add a responsible person and a confirmed booking reference or evidence in notes.'; return; }
  const selected = currentId;
  jobSaving = true; $('#job-fields').disabled = true; $('#save-job').disabled = true; $('#close-job').disabled = true;
  $('#job-error').textContent = '';
  try {
    await api(`/api/jobs/${encodeURIComponent(editingJob.id)}`, 'PUT', payload);
    jobDirty = false; $('#job-dialog').close(); editingJob = null;
    if (selected === currentId) { await loadJobs(); notify('Follow-up saved. This records your team’s outcome; it does not book an appointment or send a message.'); }
  } catch (error) { $('#job-error').textContent = error.message + (error.status === 409 ? ' Your edits are still here. Copy any notes you need, then close and refresh this enquiry before trying again.' : ' Your edits have been kept.'); }
  finally { jobSaving = false; $('#job-fields').disabled = false; $('#save-job').disabled = false; $('#close-job').disabled = false; }
});
$('#job-filter').addEventListener('change', renderJobs);
$('#refresh-jobs').addEventListener('click', async () => {
  $('#refresh-jobs').disabled = true;
  await loadJobs();
  $('#refresh-jobs').disabled = false;
});

function approvedBookingView(order) {
  const booking = order.booking || order;
  const state = booking.status || order.status;
  const box = element('div', `calendar-booking approved-booking${state === 'confirmed' ? '' : ' booking-pending'}`);
  box.append(element('strong', '', state === 'confirmed' ? 'Last resource booking confirmation' : state === 'pending' ? 'Resource booking needs review' : 'Job approved · not yet booked'));
  box.append(element('p', '', order.title || 'Approved job'));
  if (Number.isSafeInteger(order.quotePence)) box.append(element('p', '', `Agreed quote: ${money(order.quotePence)} · not a payment record`));
  if (booking.start) {
    let slot = `${formatDate(booking.start)} – ${formatDate(booking.end)}`;
    try { const formatter = new Intl.DateTimeFormat('en-GB', {dateStyle:'medium',timeStyle:'short',timeZone:order.timezone}); slot = `${formatter.format(new Date(booking.start))} – ${formatter.format(new Date(booking.end))}`; } catch { /* Keep missing times visible. */ }
    box.append(element('p', '', `${slot}${order.timezone ? ` (${order.timezone})` : ''}`));
  }
  for (const reference of booking.eventRefs || []) box.append(element('small', '', `Resource event: ${reference.eventId}`));
  if (state === 'confirmed') box.append(element('p', '', 'All required resource calendars confirmed the job when it was booked. Later calendar edits are not synced here.'));
  else if (state === 'pending') box.append(element('p', '', 'One or more calendars may have been updated. Check every resource before retrying or booking again.'));
  return box;
}
function renderApprovals() {
  const relevant = approvedOrders.filter(order => order.sourceCallId === editingJob?.id);
  $('#job-approval-section').hidden = !(line()?.workflow === 'custom_workflow' || line()?.approvedBookingEnabled || relevant.length);
  const list = $('#approved-orders'); list.replaceChildren();
  for (const order of relevant) {
    const box = element('div', 'approved-order');
    box.append(element('strong', '', order.title || 'Approved job'), element('p', '', `${money(order.quotePence)} · ${order.durationMinutes} minutes + ${order.bufferMinutes} minute buffer`), element('p', '', `Approved date: ${order.allowedDate} · ${order.earliestStart}–${order.latestFinish} (${order.timezone})`));
    box.append(element('p', '', 'Customer booking reference'), element('code', 'approval-reference', order.bookingReference));
    box.append(element('p', '', 'Share this reference with the customer through your usual channel. Switchboard has not sent it. Approval alone does not reserve a slot.'));
    if (order.booking) box.append(approvedBookingView(order));
    list.append(box);
  }
  $('#approve-job').disabled = Boolean(relevant.length) || !line()?.approvedBookingEnabled || !calendarStatus.connected || !calendars.length;
  $('#approval-help').textContent = relevant.length ? 'This enquiry already has an immutable approved job. Changes need team review; no second approval is created here.' : !line()?.approvedBookingEnabled ? 'Enable approved-job booking for this line and save the draft first.' : !calendarStatus.connected || !calendars.length ? 'Connect Google Calendar and make the resource calendars editable before approving a job.' : 'The caller must still agree to the job and chosen slot. Confirmation requires every resource calendar to accept the booking.';
}
$('#approve-job').addEventListener('click', () => {
  if (!editingJob || jobSaving || approvalSaving || !line()?.approvedBookingEnabled || !calendarStatus.connected || !calendars.length) return;
  approvalJob = editingJob; approvalDirty = false;
  const draft = $('#approval-form'); draft.reset();
  const fields = draft.elements;
  fields.title.value = extracted(editingJob, 'request').slice(0, 120);
  fields.customerName.value = extracted(editingJob, 'caller_name').slice(0, 120);
  fields.callbackNumber.value = extracted(editingJob, 'callback_number').slice(0, 16);
  const details = [extracted(editingJob, 'request')];
  for (const field of editingJob.intakeFields || []) {
    const value = extracted(editingJob, `intake_${field.key}`);
    if (value) details.push(`${field.label}: ${value}`);
  }
  fields.details.value = details.filter(Boolean).join('\n').slice(0, 4000);
  fields.earliestStart.value = line().bookingStart || '09:00';
  fields.latestFinish.value = line().bookingEnd || '17:00';
  $('#approval-timezone').textContent = `These times use ${line().timezone}. The complete job and buffer must fit inside this window.`;
  const resources = $('#approval-calendars'); resources.replaceChildren();
  for (const calendar of calendars) {
    const label = element('label', 'booking-toggle');
    const check = element('input'); check.type = 'checkbox'; check.name = 'calendarIds'; check.value = calendar.id;
    label.append(check, element('span', '', calendar.summary || calendar.id)); resources.append(label);
  }
  $('#approval-error').textContent = '';
  $('#approval-dialog').showModal();
});
function closeApproval() {
  if (approvalSaving || (approvalDirty && !window.confirm('Discard this unsaved job approval? Your follow-up notes will remain.'))) return;
  $('#approval-dialog').close(); approvalJob = null; approvalDirty = false;
}
$('#close-approval').addEventListener('click', closeApproval);
$('#cancel-approval').addEventListener('click', closeApproval);
$('#approval-dialog').addEventListener('cancel', event => { event.preventDefault(); closeApproval(); });
$('#approval-form').addEventListener('input', () => { approvalDirty = true; });
$('#approval-form').addEventListener('change', () => { approvalDirty = true; });
$('#approval-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!approvalJob || approvalSaving || !event.currentTarget.reportValidity()) return;
  const fields = event.currentTarget.elements;
  const quote = fields.quote.value.trim();
  const quotePence = Number(quote.split('.')[0]) * 100 + Number((quote.split('.')[1] || '').padEnd(2, '0'));
  const calendarIds = Array.from($('#approval-calendars').querySelectorAll('input:checked'), input => input.value);
  if (!/^[0-9]+([.][0-9]{1,2})?$/.test(quote) || !Number.isSafeInteger(quotePence) || quotePence > 1e9) { $('#approval-error').textContent = 'Enter an agreed quote with at most two decimal places (maximum £10,000,000).'; return; }
  if (calendarIds.length < 1 || calendarIds.length > 4) { $('#approval-error').textContent = 'Select between one and four resource calendars.'; return; }
  const payload = {title:fields.title.value.trim(),customerName:fields.customerName.value.trim(),callbackNumber:fields.callbackNumber.value.trim(),details:fields.details.value.trim(),quotePence,durationMinutes:Number(fields.durationMinutes.value),bufferMinutes:Number(fields.bufferMinutes.value),calendarIds,allowedDate:fields.allowedDate.value,earliestStart:fields.earliestStart.value,latestFinish:fields.latestFinish.value,approved:fields.approved.checked};
  const selected = currentId, sourceId = approvalJob.id;
  approvalSaving = true; $('#approval-fields').disabled = true; $('#save-approval').disabled = true; $('#close-approval').disabled = true; $('#cancel-approval').disabled = true;
  $('#approval-error').textContent = '';
  try {
    const result = await api(`/api/jobs/${encodeURIComponent(sourceId)}/approval`, 'POST', payload);
    approvalDirty = false; $('#approval-dialog').close(); approvalJob = null;
    if (selected === currentId && editingJob?.id === sourceId) {
      approvedOrders.push(result.job);
      renderApprovals();
      notify('Job approved. Share its booking reference with the customer through your usual channel. No slot has been booked and no message has been sent.');
      await loadJobs();
    }
  } catch (error) { $('#approval-error').textContent = `${error.message} Your approval details have been kept.`; }
  finally { approvalSaving = false; $('#approval-fields').disabled = false; $('#save-approval').disabled = false; $('#close-approval').disabled = false; $('#cancel-approval').disabled = false; }
});

function smsLabel(value) {
  return { pending: 'Queued', sending: 'Sending', accepted: 'Accepted by provider · delivery not confirmed', sent: 'Sent · delivery not confirmed', delivered: 'Delivered', failed: 'Failed', unknown: 'Result unconfirmed · needs review', skipped: 'Not sent' }[value] || 'Status unavailable';
}
function renderSmsState() {
  $('#sms-provider-state').textContent = smsLoading ? 'Checking…' : smsError ? 'Needs attention' : smsStatus.configured ? 'Sender configured' : 'Not configured';
  $('#sms-provider-state').classList.toggle('live', Boolean(smsStatus.configured && !smsError));
  $('#sms-provider-message').textContent = smsError || smsStatus.message || (smsStatus.configured ? 'SMS sender configured. Enable summaries for the intended phone line, save and activate its draft.' : 'SMS is not configured on this server yet. Existing calls and saved drafts remain available.');
  $('#sms-sender').textContent = smsStatus.sender ? `Configured sender: ${smsStatus.sender}` : '';
  $('#sms-setup').hidden = Boolean(smsStatus.configured && !smsError);
  $('#refresh-sms').disabled = busy || callActive || smsLoading;
  $('#sms-line-help').textContent = smsError ? `SMS needs attention: ${smsError}` : smsStatus.configured ? (smsStatus.automaticTestLast4 ? `Automatic summaries for your test mobile ending ${smsStatus.automaticTestLast4}. Other callers are asked first. Review delivery in Call inbox.` : 'The sender is configured. Texts are sent only after the caller’s agreement is captured; review delivery in Call inbox.') : 'You can prepare this setting now. Configure the SMS sender before activating text summaries.';
}
async function loadSms() {
  const request = ++smsRequest;
  smsLoading = true; renderSmsState();
  try {
    const next = await api('/api/sms/status');
    if (request !== smsRequest) return;
    smsStatus = next; smsError = '';
  } catch (error) { if (request === smsRequest) smsError = error.message; }
  finally { if (request === smsRequest) { smsLoading = false; renderSmsState(); } }
}
$('#refresh-sms').addEventListener('click', loadSms);

function renderCalendarChoices() {
  const select = form.elements.bookingCalendarId;
  const selected = dirty ? select.value : line()?.bookingCalendarId || '';
  select.replaceChildren(option('', 'Choose a calendar'));
  for (const calendar of calendars) select.append(option(calendar.id, `${calendar.summary || calendar.id}${calendar.timeZone ? ` · ${calendar.timeZone}` : ''}`));
  if (selected && !calendars.some(calendar => calendar.id === selected)) select.append(option(selected, `${selected} · Saved calendar, access not verified`));
  select.value = selected;
}
function renderCalendarState() {
  const providerLabel=form.elements.bookingProvider.value==='microsoft' ? 'Microsoft Outlook' : 'Google';
  $('#calendar-provider-title').textContent=providerLabel+' Calendar';
  const bookingEnabled = form.elements.bookingEnabled.checked;
  for (const key of ['bookingCalendarId', 'bookingService', 'bookingStart', 'bookingEnd', 'bookingWeekdays', 'bookingLeadHours', 'bookingHorizonDays']) form.elements[key].required = bookingEnabled;
  $('#calendar-state').textContent = calendarLoading ? 'Checking…' : calendarError ? 'Needs attention' : calendarStatus.connected ? 'Connected' : 'Not connected';
  $('#calendar-state').classList.toggle('live', calendarStatus.connected && !calendarError);
  $('#calendar-message').textContent=calendarError || (calendarStatus.connected ? `${providerLabel} connected. Choose an editable calendar in Agent studio.` : calendarStatus.configured ? `Connect your ${providerLabel} account and approve calendar access.` : `${providerLabel} is not configured on this server yet.`);
  $('#calendar-setup').hidden = calendarStatus.configured || status.role==='company';
  $('#calendar-redirect').textContent = calendarStatus.redirectUri || 'Set the public HTTPS app address on the server first.';
  $('#connect-calendar').disabled = busy || callActive || calendarLoading || !calendarStatus.configured || calendarStatus.connected;
  $('#connect-calendar').textContent = calendarStatus.connected ? `${providerLabel} connected` : `Connect ${providerLabel}`;
  $('#refresh-calendar').disabled = busy || callActive || calendarLoading;
  $('#disconnect-calendar').hidden = !calendarStatus.connected;
  $('#disconnect-calendar').disabled = busy || callActive || calendarLoading;
  const savedCalendar = dirty ? form.elements.bookingCalendarId.value : line()?.bookingCalendarId;
  const available = savedCalendar && calendars.some(calendar => calendar.id === savedCalendar);
  $('#booking-connection-help').textContent = calendarError ? `Calendar needs attention: ${calendarError}` : !calendarStatus.connected ? 'You can prepare booking rules now. Connect your calendar before activating bookings.' : savedCalendar && !available ? 'The saved calendar is not available to this account. Choose an editable calendar before activating bookings.' : 'Your calendar is connected. Saving these rules changes only the draft; activate the line to use them on telephone calls.';
}
function calendarPath(action) { return `/api/calendar/${action}?provider=${form.elements.bookingProvider.value || 'google'}${currentId ? '&lineId='+encodeURIComponent(currentId) : ''}`; }
form.elements.bookingProvider.addEventListener('change',()=>{form.elements.bookingCalendarId.value='';loadCalendar();});
async function loadCalendar() {
  const request = ++calendarRequest;
  calendarLoading = true; calendars=[]; calendarStatus={configured:false,connected:false}; renderCalendarChoices(); renderCalendarState();
  try {
    const next = await api(calendarPath('status'));
    if (request !== calendarRequest) return;
    calendarStatus = next; calendarError = next.error || '';
    const result = next.connected ? await api(calendarPath('calendars')) : { calendars: [] };
    if (request !== calendarRequest) return;
    calendars = result.calendars || [];
  } catch (error) { if (request === calendarRequest) { calendarError = error.message; calendars = []; } }
  finally {
    if (request === calendarRequest) { calendarLoading = false; renderCalendarChoices(); renderCalendarState(); }
  }
}
$('#refresh-calendar').addEventListener('click', loadCalendar);
$('#disconnect-calendar').addEventListener('click', async () => {
  if (busy || callActive || calendarLoading || !calendarStatus.connected) return;
  if (!window.confirm('Disconnect this calendar account from Switchboard? New bookings will stop. Existing appointments and in-flight requests are not cancelled.')) return;
  setBusy(true);
  try {
    await api(calendarPath('disconnect'), 'POST', {});
    await loadCalendar();
    notify('Google Calendar disconnected from Switchboard. Existing appointments are unchanged. After reconnecting, check each line’s selected calendar before activating bookings. You can revoke Google access separately in your Google Account.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});

$('#connect-calendar').addEventListener('click', async () => {
  if (busy || callActive || calendarLoading || !calendarStatus.configured || calendarStatus.connected || !confirmDiscard()) return;
  setBusy(true);
  try {
    const result = await api(calendarPath('connect'), 'POST', {});
    const destination = new URL(result.url);
    if (!['https://accounts.google.com','https://login.microsoftonline.com'].includes(destination.origin)) throw new Error('The calendar sign-in address was not recognised.');
    dirty = false;
    window.location.assign(destination.href);
  } catch (error) { notify(error.message, true); setBusy(false); }
});

async function loadProviderChoices() {
  providerHealthy = false;
  if (!status.configured) { voices = []; numbers = []; return; }
  const results = await Promise.allSettled([api('/api/voices'), api('/api/numbers')]);
  if (results[0].status === 'fulfilled') voices = results[0].value.voices || [];
  if (results[1].status === 'fulfilled') numbers = results[1].value.numbers || [];
  const failed = results.filter((item) => item.status === 'rejected');
  providerHealthy = failed.length === 0;
  if (failed.length) notify(`Voice connection needs attention: ${failed.map((item) => item.reason.message).join(' ')}`, true);
}
async function loadWorkspace() {
  const previousId = currentId;
  const draftLine = dirty || editingBrain ? line() : null;
  setBusy(true);
  try {
    status = await api('/api/status');
    renderState();
    if (!status.authenticated) { showLogin(); return; }
    showWorkspace();
    if(status.enrollmentRequired){setBusy(false);showView('security');notify('Authenticator setup is required before company data is available.');return;}
    const result = await api('/api/lines');
    lines = result.lines;
    const requestedLine=new URL(window.location.href).searchParams.get('lineId');
    if (!currentId && lines.some(item=>item.id===requestedLine)) currentId=requestedLine;
    if (!lines.some((item) => item.id === currentId)) currentId = lines[0]?.id || null;
    if (previousId !== currentId) resetDataConnection();
    if (draftLine?.id === currentId) replaceLine(draftLine);
    if (previousId !== currentId || !editingBrain) resetBrain();
    await Promise.all([loadProviderChoices(), loadCalendar(), loadSms(), loadDataConnection()]);
    if (previousId !== currentId || !dirty) fillForm(); else renderState();
    await Promise.all([loadCalls(), loadJobs(), ...($('#brain-view').hidden ? [] : [loadBrain(), loadDemo(), loadCustomers()])]);
    if (!previousId && status.role==='company') showView('onboarding');
    const locationUrl = new URL(window.location.href);
    const emailResult = locationUrl.searchParams.get('email');
    if (emailResult === 'connected' || emailResult === 'error') {
      showView('email');
      if (emailResult === 'error') notify('Mailbox connection did not complete. Check Requested emails for details.', true);
      else notify('Sending mailbox connected. Save the email settings, then prepare and activate the revised agent.');
      locationUrl.searchParams.delete('email');
      window.history.replaceState(null, '', locationUrl.pathname + locationUrl.search + locationUrl.hash);
    }
    const calendarResult = locationUrl.searchParams.get('calendar');
    if (calendarResult === 'connected' || calendarResult === 'error') {
      showView('connection');
      if (calendarResult === 'error') notify(calendarError || 'Google Calendar connection did not complete. Choose Connect Google Calendar to try again.', true);
      else notify(calendarStatus.connected ? 'Google Calendar connected. Choose a calendar and booking rules for each phone line.' : 'Returned from Google. Check the calendar connection before enabling bookings.', !calendarStatus.connected);
      locationUrl.searchParams.delete('calendar');
      window.history.replaceState(null, '', locationUrl.pathname + locationUrl.search + locationUrl.hash);
    }
  } catch (error) { notify(error.message, true); if ($('.shell').hidden) { $('#signed-out').hidden=false; $('#signed-out-message').textContent=error.message; } }
  finally { setBusy(false); }
}

form.addEventListener('input', () => {
  dirty = true;
  renderRanges();
  renderState();
});
form.addEventListener('change', () => { dirty = true; renderState(); });
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || callActive || !dirty || !line() || !form.reportValidity()) return;
  setBusy(true);
  try {
    const result = await api(`/api/lines/${currentId}`, 'PUT', { revision: line().revision, ...formValues() });
    replaceLine(result.line);
    fillForm();
    notify('Draft saved. Your live phone agent has not changed.');
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => $(`#${button.dataset.close}`).close());
$('#add-line').addEventListener('click', () => {
  if (busy || callActive || !confirmDiscard()) return;
  $('#new-line-error').textContent = '';
  $('#new-line-form').reset();
  $('#new-line-dialog').showModal();
});
$('#new-line-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const dialogForm = event.currentTarget;
  const submit = dialogForm.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const result = await api('/api/lines', 'POST', Object.fromEntries(new FormData(dialogForm)));
    replaceLine(result.line);
    currentId = result.line.id;
    resetDataConnection();
    onboardingDirty = false;
    resetBrain();
    jobDetailRequest++;
    fillForm();
    calls = []; jobs = []; jobData = null;
    renderCalls(); renderJobs();
    $('#new-line-dialog').close();
    await Promise.all([loadCalendar(), loadDataConnection()]);
    showView('studio');
    notify('New line created. Tune its settings, then connect a number when you are ready.');
  } catch (error) { $('#new-line-error').textContent = error.message; }
  finally { submit.disabled = false; }
});
$('#preview-prompt').addEventListener('click', async () => {
  if (!line() || busy) return;
  setBusy(true);
  try {
    const result = await api(`/api/lines/${currentId}/prompt`);
    $('#prompt-label').textContent = `${line().name} · Saved revision ${line().revision}${dirty ? ' · Your unsaved edits are not included.' : ''}`;
    $('#greeting-preview').textContent = result.greeting;
    $('#prompt-content').textContent = result.prompt;
    $('#prompt-dialog').showModal();
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
$('#activate').addEventListener('click', () => {
  const current = line();
  if (!current || dirty || busy || callActive || !status.configured || !status.webhookReady || !current.phoneNumber) return;
  $('#activation-summary').textContent = `${current.name} · ${current.phoneNumber} · Saved revision ${current.revision}`;
  $('#activation-error').textContent = '';
  $('#activate-dialog').showModal();
});
$('#confirm-activate').addEventListener('click', async () => {
  if (busy || callActive || dirty) return;
  const button = $('#confirm-activate');
  button.disabled = true;
  button.textContent = 'Activating…';
  setBusy(true);
  try {
    const result = await api(`/api/lines/${currentId}/activate`, 'POST', { revision: line().revision });
    replaceLine(result.line);
    fillForm();
    $('#activate-dialog').close();
    notify(`Revision ${result.line.revision} is now active on ${result.line.phoneNumber}.`);
    await Promise.all([loadProviderChoices(), ...(brainData ? [loadBrain()] : [])]);
    renderChoices();
  } catch (error) { $('#activation-error').textContent = error.message; }
  finally { button.disabled = false; button.textContent = 'Activate line'; setBusy(false); }
});
$('#restore-live').addEventListener('click', async () => {
  const current = line();
  if (!current || busy || callActive || dirty || $('#restore-live').disabled) return;
  setBusy(true);
  try {
    const result = await api(`/api/lines/${current.id}/rollback`, 'POST', { revision:current.revision, liveAgentId:current.live.agentId, previousAgentId:current.previousLive.agentId });
    replaceLine(result.line);
    fillForm();
    notify(`Restored live revision ${result.line.live.revision}. Your saved draft is unchanged.`);
    await Promise.all([loadProviderChoices(), ...(brainData ? [loadBrain()] : [])]);
    renderChoices();
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
function voiceEnded() {
  callActive = false;
  $('#voice-orb').classList.remove('active');
  renderState();
  $('#voice-status').textContent = 'Voice test ended. Results appear in the inbox when the public webhook is connected.';
  loadCalls();
  if (line()?.demoDataset) loadDemo();
}
$('#test-call').addEventListener('click', async () => {
  if (busy || callActive || dirty || !line() || !status.configured) return;
  if (!navigator.mediaDevices?.getUserMedia) { notify('Voice testing needs a microphone and HTTPS (or localhost).', true); return; }
  if (!window.confirm('Start a real voice test using your saved draft? Retell records and transcribes this test; usage charges apply. Browser tests do not transfer to real phone numbers, create calendar appointments or send texts.')) return;
  setBusy(true);
  try {
    const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
    microphone.getTracks().forEach((track) => track.stop());
    voiceModule ||= await import('/voice-client.js');
    const session = await api(`/api/lines/${currentId}/web-call`, 'POST', { revision: line().revision });
    callActive = true;
    $('#voice-status').textContent = 'Connecting your microphone…';
    renderState();
    await voiceModule.startVoiceCall({
      ...session,
      onUpdate: (value) => {
        $('#voice-status').textContent = value === 'live' ? 'Connected. You can speak to your agent now.' : 'Connecting your microphone…';
        $('#voice-orb').classList.toggle('active', value === 'live');
      },
      onEnded: voiceEnded,
      onError: (error) => notify(error.message || 'The voice call could not connect. Please try again.', true),
    });
  } catch (error) { voiceEnded(); notify(error.message || 'Could not start the voice test.', true); }
  finally { setBusy(false); }
});
$('#stop-call').addEventListener('click', async () => {
  $('#stop-call').disabled = true;
  try { await voiceModule?.stopVoiceCall(); }
  catch (error) { notify(error.message, true); }
  finally { voiceEnded(); $('#stop-call').disabled = false; }
});
$('#refresh-calls').addEventListener('click', async () => {
  const button = $('#refresh-calls');
  button.disabled = true;
  await loadCalls();
  button.disabled = false;
});
$('#refresh-connection').addEventListener('click', async () => {
  setBusy(true);
  try {
    status = await api('/api/status');
    notify(status.configured ? 'Server connection settings are present. Checking voices and phone numbers…' : 'Retell is not configured yet. Add the server environment settings, then restart.');
    await loadProviderChoices();
    renderChoices();
  } catch (error) { notify(error.message, true); }
  finally { setBusy(false); }
});
$('#close-login').addEventListener('click', () => $('#login-dialog').close());
$('#login-dialog').addEventListener('click', (event) => {
  if (event.target !== event.currentTarget) return;
  const bounds = event.currentTarget.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
});
$('#login-dialog').addEventListener('close', () => {
  loginDismissed = true;
  loginMfa(false);
  $('#login-form').elements.password.value = '';
  $('#login-error').textContent = '';
  $('#reopen-login').focus();
});
$('#reopen-login').addEventListener('click', () => showLogin(true));
$('#operator-login').addEventListener('change', () => {
  const operator = $('#operator-login').checked;
  $('#login-email-label').hidden = operator;
  $('#login-form').elements.email.required = !operator;
  $('#login-form').elements.email.disabled = operator;
  $('#login-form').elements.password.value = '';
  $('#login-error').textContent = '';
});
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const loginForm = event.currentTarget;
  const button = loginForm.querySelector('[type=submit]');
  button.disabled = true;
  $('#login-error').textContent = '';
  try {
    const credentials = { password: loginForm.elements.password.value };
    if (!$('#operator-login').checked) credentials.email = loginForm.elements.email.value;
    const result = $('#login-mfa').hidden ? await api('/api/login', 'POST', credentials) : await api('/api/login/mfa', 'POST', {code:loginForm.elements.code.value.trim()});
    if(result.mfaRequired) {loginMfa(true);return;}
    onboardingDirty = dirty = jobDirty = approvalDirty = brainDirty = false;
    window.location.replace('/');
  } catch (error) { $('#login-error').textContent = error.message; }
  finally { button.disabled = false; }
});
$('#logout').addEventListener('click', async () => {
  if (busy || callActive || !confirmDiscard()) return;
  try {
    resetDataConnection();
    await api('/api/logout', 'POST', {});
    onboardingDirty = dirty = jobDirty = approvalDirty = brainDirty = false;
    $('.shell').hidden = true;
    window.location.replace('/');
  } catch (error) { notify(error.message, true); }
});
window.addEventListener('beforeunload', (event) => {
  if (emailControls.isDirty() || workspaceDirty || onboardingDirty || dirty || callActive || jobDirty || jobSaving || approvalDirty || approvalSaving || brainDirty || brainSaving) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener('pagehide', () => { clearSourceCredentials(); voiceModule?.stopVoiceCall(); });
const privacyControls=createPrivacy({api,line,setBusy,notify});
const emailControls=createEmailControls({api,line,replaceLine,setBusy,notify});
const controls=createControls({api,line,setBusy,notify});
const customerWorkspace=createWorkspace({api,line,replaceLine,refreshLine:fillForm,loadImport:async()=>{await loadDataConnection();await loadCustomers();},setBusy,setDirty:value=>{workspaceDirty=value;}});
loadWorkspace();


// Imported data is kept out of the shared knowledge prompt and browser voice tests.
function customerFieldLabels(fields) { return Object.fromEntries(Object.entries(fields).map(([key,value])=>[line()?.customerFields?.find(f=>f.key===key)?.label || key,value])); }
function invalidateCustomerPreview() { customerPreview=null; $('#customer-import').disabled=true; $('#customer-preview-result').textContent=''; }
function renderCustomerMapping(columns) {
  const current=line(), area=$('#customer-mapping'); area.replaceChildren();
  if (!current) return;
  for (const [index,source] of columns.entries()) {
    const field=current.customerFields?.find(f=>f.source===source);
    const label=element('label','',source), select=element('select');
    select.dataset.source=source; select.dataset.key=field?.key || `field_${index+1}`;
    for (const [key,title] of [['skip','Do not import'],['reference','Customer reference'],['phone','Verification mobile'],['read','Readable by verified caller'],['write','Readable and editable'],['private','Private — never sent to agent']]) {
      if (key==='write' && sourceBound() && !sourceFieldWritable(source)) continue;
      select.append(option(key,title));
    }
    select.value=source===current.customerReferenceColumn ? 'reference' : source===current.customerPhoneColumn ? 'phone' : field ? field.writable && (!sourceBound() || sourceFieldWritable(source)) ? 'write' : field.readable ? 'read' : 'private' : source==='Source record ID' ? 'reference' : 'skip';
    select.addEventListener('change',invalidateCustomerPreview); label.append(select); area.append(label);
  }
  renderDataConnectionState();
}
async function loadCustomers() {
  const id=currentId, request=++customerLoad;
  customerUpload=null; invalidateCustomerPreview(); $('#customer-file').value=''; $('#customer-sheet').value=''; $('#customer-sheet-label').hidden=true;
  $('#customer-record').textContent=''; $('#customer-status').textContent=''; $('#customer-count').textContent='';
  $('#customer-panel').hidden=!line() || !!line().demoDataset;
  if ($('#customer-panel').hidden) return;
  const current=line(); $('#customer-enabled').checked=!!current.customerRecordsEnabled; $('#customer-create').checked=!!current.customerCreateEnabled && !sourceBound();
  const columns=dataConnectionLine===id && dataConnection?.columns?.length ? dataConnection.columns : [...new Set([current.customerReferenceColumn,current.customerPhoneColumn,...(current.customerFields || []).map(f=>f.source)].filter(Boolean))];
  renderCustomerMapping(columns);
  try { const data=await api(`/api/lines/${id}/customers`); if (id===currentId && request===customerLoad && status.authenticated) $('#customer-count').textContent=`${data.count} customer records · ${data.source}`; }
  catch (error) { if (id===currentId && request===customerLoad && status.authenticated) $('#customer-status').textContent=error.message; }
}
function customerRules() {
  const fields=[], refs=[], phones=[];
  for (const select of $('#customer-mapping').querySelectorAll('select')) {
    const source=select.dataset.source, role=select.value;
    if (role==='reference') refs.push(source);
    else if (role==='phone') phones.push(source);
    else if (role!=='skip') fields.push({key:select.dataset.key,source,label:source,readable:role!=='private',writable:role==='write' && (!sourceBound() || sourceFieldWritable(source))});
  }
  if (refs.length!==1 || phones.length!==1 || !fields.length) throw new Error('Choose one customer reference, one verification mobile and at least one other field.');
  return {customerReferenceColumn:refs[0],customerPhoneColumn:phones[0],customerFields:fields,customerRecordsEnabled:$('#customer-enabled').checked,customerCreateEnabled:$('#customer-create').checked && !sourceBound()};
}
async function customerAction(action) {
  if (busy || callActive || !line() || !status.authenticated) return;
  if (dirty) { $('#customer-status').textContent='Save or discard your Agent studio changes first.'; return; }
  const selected=currentId; setBusy(true);
  try { await action(); } catch (error) { if(selected===currentId && status.authenticated) $('#customer-status').textContent=error.message; } finally { setBusy(false); }
}
$('#customer-file').addEventListener('change',()=>{customerUpload=null;invalidateCustomerPreview();$('#customer-sheet-label').hidden=!/\.xlsx$/i.test($('#customer-file').files[0]?.name || '');});
$('#customer-sheet').addEventListener('input',()=>{customerUpload=null;invalidateCustomerPreview();});
for (const id of ['customer-enabled','customer-create']) $('#'+id).addEventListener('change',invalidateCustomerPreview);
$('#customer-source-settings').addEventListener('click',()=>showView('connection'));
$('#customer-inspect').addEventListener('click',()=>customerAction(async()=>{
  if(sourceBound()) throw new Error('This line uses a connected source. Use its source import instead of uploading a file.');
  const file=$('#customer-file').files[0], selected=currentId;
  if (!file || !/\.(csv|json|xlsx)$/i.test(file.name)) throw new Error('Choose a CSV, JSON or Excel (.xlsx) file.');
  const excel=/\.xlsx$/i.test(file.name); if(file.size>(excel ? 2000000 : 180000)) throw new Error(excel ? 'Choose an Excel file up to 2 MB.' : 'Choose a CSV or JSON file up to 180 KB.');
  let upload;
  if(excel) {
    const sheetName=$('#customer-sheet').value.trim();if(!sheetName)throw new Error('Enter the exact Excel worksheet name.');
    const bytes=new Uint8Array(await file.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    upload={format:'xlsx',data:btoa(binary),sheetName};
  } else upload={format:file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json',data:await file.text()};
  const result=await api(`/api/lines/${selected}/customers/${excel ? 'excel' : 'inspect'}`,'POST',excel ? {...upload,revision:line().revision,inspect:true} : upload);
  if(selected!==currentId || !status.authenticated)return;
  customerUpload=upload;invalidateCustomerPreview();renderCustomerMapping(result.columns);$('#customer-mapping-details').open=true;
  $('#customer-status').textContent=`Read ${result.count} rows. Review every column before saving or previewing.`;
}));
async function saveCustomerRules() {
  const selected=currentId;
  const result=await api(`/api/lines/${selected}`,'PUT',{revision:line().revision,...customerRules()});
  if(selected!==currentId || !status.authenticated)throw new Error('The selected workspace changed.');
  replaceLine(result.line); fillForm(); invalidateCustomerPreview();
}
$('#customer-save').addEventListener('click',()=>customerAction(async()=>{await saveCustomerRules();$('#customer-status').textContent='Access rules saved as a draft. Activate separately in Agent studio.';}));
$('#customer-preview').addEventListener('click',()=>customerAction(async()=>{
  if (sourceBound() ? !dataConnection?.connected : !customerUpload) throw new Error(sourceBound() ? 'The source is disconnected. Customer lookups and imports are stopped.' : 'Read a customer file first.');
  await saveCustomerRules();
  const selected=currentId, payload={...(sourceBound() ? {} : customerUpload),revision:line().revision};
  const endpoint=sourceBound() ? 'connection/sync' : customerUpload.format==='xlsx' ? 'customers/excel' : 'customers/import';
  const result=await api(`/api/lines/${selected}/${endpoint}`,'POST',payload);
  if(selected!==currentId || !status.authenticated)return;
  customerPreview={payload:{...payload,digest:result.digest,confirmed:true},endpoint,lineId:selected};
  $('#customer-preview-result').textContent=JSON.stringify((result.sample || []).map(item=>({...item,fields:customerFieldLabels(item.fields)})),null,2);
  $('#customer-status').textContent=`Preview: ${result.count} new records. ${result.message || ''} Review the sample before importing.`;
}));
$('#customer-import').addEventListener('click',()=>customerAction(async()=>{
  if (!customerPreview || customerPreview.lineId!==currentId) throw new Error('Preview these records first.');
  const selected=currentId, preview=customerPreview;
  const result=await api(`/api/lines/${selected}/${preview.endpoint}`,'POST',preview.payload);
  if(selected!==currentId || !status.authenticated)return;
  if(result.line)replaceLine(result.line);
  await Promise.all([loadCustomers(),loadDataConnection()]);$('#customer-mapping-details').open=false;
  if(!$('#workspace-view').hidden)await customerWorkspace.load();
  if(!$('#controls-view').hidden)await controls.load(false);
  if(!$('#privacy-view').hidden)await privacyControls.load();
  if(!$('#email-view').hidden)await emailControls.load();
  $('#customer-status').textContent=`Imported ${result.count} records. Existing records were not overwritten.`;
}));
$('#customer-search').addEventListener('submit',event=>{
  event.preventDefault();customerAction(async()=>{
    const selected=currentId;
    const result=await api(`/api/lines/${selected}/customers?reference=${encodeURIComponent($('#customer-reference').value.trim())}`);
    if(selected!==currentId || !status.authenticated)return;
    $('#customer-record').textContent=result.customer ? JSON.stringify({...result.customer,fields:customerFieldLabels(result.customer.fields)},null,2) : 'No matching customer record.';
  });
});

// Customer source setup never reads saved credentials back into the browser.
function sourceBound() { return Boolean(line()?.customerConnectionId); }
function sourceFieldWritable(source) { return dataConnectionLine===currentId && dataConnection?.connected && dataConnection?.writesEnabled && dataConnection.allowedWriteFields?.includes(source); }
function fillSourceWritePolicy() {
  const connection=dataConnectionLine===currentId ? dataConnection : null;
  $('#data-source-writes-enabled').checked=!!connection?.writesEnabled;
  $('#data-source-write-fields').value=(connection?.allowedWriteFields || []).join(',');
  $('#data-source-write-candidates').textContent='Available routine fields: '+(connection?.writableCandidates || []).map(field=>`${field.label || field.key} (${field.key})`).join(',');
}
function clearSourceCredentials() {
  for(const input of document.querySelectorAll('[data-source-secret]')) input.value='';
}
function resetDataConnection() {
  closeSourceDisconnect(false);
  dataConnectionRequest++;dataConnection=null;dataConnectionLine=null;dataConnectionLoading=false;dataConnectionError='';
  customerLoad++;customerUpload=null;customerPreview=null;
  clearSourceCredentials();$('#data-source-form').reset();renderSourceKind();fillSourceWritePolicy();
  for(const id of ['customer-record','customer-preview-result','customer-count','customer-status']) $('#'+id).textContent='';
  $('#customer-file').value='';$('#customer-sheet').value='';$('#customer-mapping').replaceChildren();$('#customer-mapping-details').open=false;
  $('#customer-import').disabled=true;renderDataConnectionState();
}
function renderSourceKind() {
  const kind=$('#data-source-kind').value,hubspot=kind==='hubspot',sheets=kind==='google_sheets',salesforce=kind==='salesforce';
  $('#data-source-hubspot').hidden=!hubspot;$('#data-source-oauth').hidden=hubspot;
  $('#data-source-salesforce').hidden=!salesforce;$('#data-source-region-label').hidden=kind!=='zoho';$('#data-source-properties-label').hidden=sheets;$('#data-source-sheets').hidden=!sheets;
  for(const [id,required] of [['data-source-token',hubspot],['data-source-client-id',!hubspot],['data-source-client-secret',!hubspot],['data-source-refresh-token',!hubspot],['data-source-properties',!sheets],['data-source-sheet-id',sheets],['data-source-sheet-name',sheets],['data-source-reference',sheets],['data-source-salesforce-instance',salesforce]]) {$('#'+id).required=required;$('#'+id).disabled=!required;}
  $('#data-source-oauth-help').textContent=sheets ? 'Use a Google OAuth grant with Sheets read-only access. Calendar access does not grant permission to read spreadsheets.' : salesforce ? 'Use a Salesforce OAuth refresh grant with API access and permission to read Contacts. The instance must match the authorised account.' : 'Use Zoho Contacts read and Fields metadata read permissions, with a refresh token for the selected data centre.';
}
function renderDataConnectionState() {
  const current=line(),bound=sourceBound(),connection=dataConnectionLine===currentId ? dataConnection : null;
  const locked=busy || callActive || !current || !status.authenticated;
  $('#data-source-writes-form').hidden=!bound || !connection?.writeSupported;
  for(const id of ['data-source-writes-enabled','data-source-write-fields','data-source-writes-save']) $('#'+id).disabled=locked || dataConnectionLoading || !connection?.connected;
  $('#data-source-fields').disabled=locked || dataConnectionLoading || !connection?.configured || bound || !!current?.demoDataset || !!current?.live || !!current?.prepared;
  $('#data-source-form').hidden=bound;
  $('#data-source-refresh').disabled=locked || dataConnectionLoading;
  $('#data-source-map').hidden=!bound;$('#data-source-map').disabled=locked || dataConnectionLoading;
  $('#data-source-reconnect').hidden=!bound || !connection || connection.connected;$('#data-source-reconnect').disabled=locked || dataConnectionLoading;
  $('#data-source-disconnect').hidden=!connection?.connected;$('#data-source-disconnect').disabled=locked || dataConnectionLoading;
  if(dataDisconnectLine!==currentId || !connection?.connected || !status.authenticated)closeSourceDisconnect(false);
  $('#data-source-disconnect-confirm').disabled=locked || dataConnectionLoading;$('#data-source-disconnect-cancel').disabled=busy;
  $('#data-source-status').textContent=dataConnectionLoading ? 'Checking this line’s customer connection…' : dataConnectionError || (!current ? 'Select a line first.' : !connection ? 'Customer connection status has not loaded.' : !connection.configured ? 'The operator must enable encrypted customer connections on the server before setup.' : bound ? `${connection.label || 'Customer source'} · ${connection.connected ? connection.writesEnabled ? 'Connected, permitted CRM updates' : 'Connected, read-only' : 'Disconnected'} · ${connection.recordCount || 0} imported records${connection.lastSyncAt ? ` · Imported ${formatDate(connection.lastSyncAt)}` : ''}. ${connection.connected ? 'Review the column permissions in Client brain.' : 'New customer lookups are stopped. Existing imported records remain stored. Reconnect the same source when ready.'}` : current.prepared || current.live || current.demoDataset ? 'Create a new empty draft line to connect a customer source.' : 'No customer system connected. Test the credentials to save this line’s source.');
  $('#customer-file-controls').hidden=bound;
  $('#customer-source-help').hidden=!bound;$('#customer-source-settings').hidden=!bound;
  $('#customer-source-help').textContent=connection?.connected ? `${connection.label}: ${connection.writesEnabled ? 'Permitted CRM updates are enabled. Choose readable and editable only for approved routine fields; save access rules and prepare the agent separately.' : 'Read-only source. Choose customer reference, verification mobile and readable fields, then preview the initial import.'} Verified calls recheck the source. New customer creation is disabled.` : 'This line is bound to a disconnected or unavailable source. New lookups and imports are stopped; stored records remain.';
  $('#customer-create').disabled=locked || bound;if(bound)$('#customer-create').checked=false;
  for(const id of ['customer-file','customer-sheet','customer-inspect']) $('#'+id).disabled=locked || bound;
  for(const select of $('#customer-mapping').querySelectorAll('select'))select.disabled=locked || (bound && dataConnectionLoading);
  $('#customer-enabled').disabled=locked;$('#customer-save').disabled=locked || (bound && dataConnectionLoading);
  $('#customer-preview').disabled=locked || (bound && (dataConnectionLoading || !connection?.connected || !!connection?.recordCount));
  $('#customer-preview').textContent=bound ? 'Preview source import' : 'Preview import';
  $('#customer-import').disabled=locked || !customerPreview || (bound && (dataConnectionLoading || !connection?.connected || !!connection?.recordCount));
}
async function loadDataConnection() {
  const selected=currentId,request=++dataConnectionRequest;
  if(!selected || !status.authenticated)return;
  dataConnectionLoading=true;dataConnectionError='';renderDataConnectionState();
  try {
    const result=await api(`/api/lines/${selected}/connection`);
    if(selected!==currentId || request!==dataConnectionRequest || !status.authenticated)return;
    dataConnection=result;dataConnectionLine=selected;fillSourceWritePolicy();
    if(!$('#brain-view').hidden && sourceBound() && !customerPreview)renderCustomerMapping(result.columns || []);
  } catch(error) {if(selected===currentId && request===dataConnectionRequest && status.authenticated){dataConnectionError=error.message;dataConnection=null;fillSourceWritePolicy();}}
  finally {if(selected===currentId && request===dataConnectionRequest){dataConnectionLoading=false;renderDataConnectionState();}}
}
async function sourceAction(action) {
  if(busy || callActive || !line() || !status.authenticated)return;
  if(dirty){dataConnectionError='Save or discard your Agent studio changes first.';renderDataConnectionState();return;}
  const selected=currentId;setBusy(true);dataConnectionError='';
  try{await action();}catch(error){if(selected===currentId && status.authenticated)dataConnectionError=error.message;}
  finally{setBusy(false);}
}
$('#data-source-kind').addEventListener('change',()=>{
  clearSourceCredentials();renderSourceKind();
  $('#data-source-properties').value=$('#data-source-kind').value==='zoho' ? 'First_Name,Last_Name,Email,Phone,Mobile' : $('#data-source-kind').value==='salesforce' ? 'FirstName,LastName,Email,Phone,MobilePhone' : 'firstname,lastname,email,phone,mobilephone';
});
$('#data-source-form').addEventListener('submit',event=>{
  event.preventDefault();if(!event.currentTarget.reportValidity())return;return sourceAction(async()=>{
    if(sourceBound())return;
    const kind=$('#data-source-kind').value,selected=currentId;
    const credentials=kind==='hubspot' ? {accessToken:$('#data-source-token').value.trim()} : {clientId:$('#data-source-client-id').value.trim(),clientSecret:$('#data-source-client-secret').value.trim(),refreshToken:$('#data-source-refresh-token').value.trim()};
    const config=kind==='google_sheets' ? {spreadsheetId:$('#data-source-sheet-id').value.trim(),sheetName:$('#data-source-sheet-name').value.trim(),referenceColumn:$('#data-source-reference').value.trim(),writableFields:[]} : {fields:$('#data-source-properties').value.split(',').map(x=>x.trim()).filter(Boolean),writableFields:[],...(kind==='zoho' ? {region:$('#data-source-region').value} : kind==='salesforce' ? {environment:$('#data-source-salesforce-environment').value,instanceUrl:$('#data-source-salesforce-instance').value.trim()} : {allowNonAtomicUpdates:false})};
    const result=await api(`/api/lines/${selected}/connection`,'POST',{revision:line().revision,kind,label:$('#data-source-label').value.trim(),credentials,config});
    clearSourceCredentials();
    if(selected!==currentId || !status.authenticated)return;
    replaceLine(result.line);dataConnection=result;dataConnectionLine=selected;fillSourceWritePolicy();fillForm();
    notify('Customer connection saved. Review its columns in Client brain, then preview and import the records.');
  });
});
$('#data-source-writes-form').addEventListener('submit',event=>{
  event.preventDefault();return sourceAction(async()=>{
    const selected=currentId,enabled=$('#data-source-writes-enabled').checked;
    const allowedFields=enabled ? $('#data-source-write-fields').value.split(',').map(value=>value.trim()).filter(Boolean) : [];
    const result=await api(`/api/lines/${selected}/connection/writes`,'POST',{revision:line().revision,enabled,allowedFields});
    if(selected!==currentId || !status.authenticated)return;
    replaceLine(result.line);dataConnection=result;dataConnectionLine=selected;fillSourceWritePolicy();fillForm();invalidateCustomerPreview();
    notify('CRM policy saved. Review editable fields in Client brain, then prepare and test the saved agent.');
  });
});
$('#data-source-refresh').addEventListener('click',()=>loadDataConnection());
$('#data-source-map').addEventListener('click',()=>{showView('brain');$('#customer-mapping-details').open=true;$('#customer-panel').scrollIntoView({behavior:'smooth',block:'start'});});
$('#data-source-reconnect').addEventListener('click',()=>sourceAction(async()=>{
  const selected=currentId,result=await api(`/api/lines/${selected}/connection/reconnect`,'POST',{revision:line().revision});
  if(selected!==currentId || !status.authenticated)return;
  invalidateCustomerPreview();replaceLine(result.line);dataConnection=result;dataConnectionLine=selected;fillSourceWritePolicy();fillForm();
}));
function closeSourceDisconnect(restoreFocus=true) {
  dataDisconnectLine=null;
  $('#data-source-disconnect-confirmation').hidden=true;
  $('#data-source-disconnect').setAttribute('aria-expanded','false');
  if(restoreFocus)$('#data-source-disconnect').focus();
}
$('#data-source-disconnect').addEventListener('click',()=>{
  if(busy || callActive || !status.authenticated || dataConnectionLine!==currentId || !dataConnection?.connected)return;
  dataDisconnectLine=currentId;
  $('#data-source-disconnect-confirmation').hidden=false;
  $('#data-source-disconnect').setAttribute('aria-expanded','true');
  $('#data-source-disconnect-cancel').focus();
});
$('#data-source-disconnect-cancel').addEventListener('click',()=>{if(!busy)closeSourceDisconnect();});
$('#data-source-disconnect-confirmation').addEventListener('keydown',event=>{
  if(event.key==='Escape' && !busy){event.preventDefault();closeSourceDisconnect();}
});
$('#data-source-disconnect-confirm').addEventListener('click',async()=>{
  let disconnected=false;
  await sourceAction(async()=>{
  if(dataDisconnectLine!==currentId || dataConnectionLine!==currentId || !dataConnection?.connected)return;
  const selected=currentId,result=await api(`/api/lines/${selected}/connection/disconnect`,'POST',{revision:line().revision});
  if(selected!==currentId || !status.authenticated)return;
  closeSourceDisconnect(false);clearSourceCredentials();invalidateCustomerPreview();replaceLine(result.line);dataConnection=result;dataConnectionLine=selected;fillSourceWritePolicy();fillForm();disconnected=true;
  });
  if(disconnected)$('#data-source-reconnect').focus();
});
renderSourceKind();


function fillOnboarding() {
  if (onboardingDirty) return;
  const current=line(), setup=$('#onboarding-form');
  for(const key of ['businessName','services','serviceArea','businessHours','instructions']) setup.elements[key].value=current?.[key] || '';
  $('#onboarding-company').textContent=status.companyName || current?.businessName || 'Select a line to set up.';
  $('#onboarding-state').textContent=current?.live ? 'Live · changes stay in draft' : 'Draft setup';
  $('#onboarding-saved').textContent='';
  $('#onboarding-phone').textContent=current?.live ? `Connected receiving number: ${current.live.phoneNumber}` : 'No live receiving number assigned yet.';
}
$('#onboarding-form').addEventListener('input',()=>{onboardingDirty=true;});
$('#onboarding-form').addEventListener('submit',async event=>{
  event.preventDefault(); if(busy || !line()) return;
  if(dirty) {$('#onboarding-saved').textContent='Save or discard your Agent studio edits first.'; return;}
  const input={revision:line().revision,...Object.fromEntries(new FormData(event.currentTarget))};
  setBusy(true);
  try {const result=await api(`/api/lines/${currentId}`,'PUT',input);replaceLine(result.line);onboardingDirty=false;fillForm();$('#onboarding-saved').textContent='Business details and rules saved as a draft.';}
  catch(error){$('#onboarding-saved').textContent=error.message;}
  finally{setBusy(false);}
});
function showInvite(result) {
  $('#company-invite').hidden=false;$('#company-invite-url').value=result.inviteUrl;
  $('#company-invite-expiry').textContent=`One use. Expires ${formatDate(result.expiresAt)}. Share privately with the owner.`;
}
async function loadCompanies() {
  if(status.role!=='admin') return;
  try {
    const {companies}=await api('/api/companies'),list=$('#company-list');list.replaceChildren();
    for(const company of companies) {
      const row=element('div','card compact');row.append(element('h3','',company.name),element('p','',company.email),element('p','field-help',company.active ? 'Owner account active' : 'Waiting for owner setup'));
      const button=element('button','button quiet','Create new setup link');button.type='button';
      button.addEventListener('click',async()=>{button.disabled=true;try{showInvite(await api(`/api/companies/${company.id}/invite`,'POST',{}));}catch(error){$('#company-error').textContent=error.message;}finally{button.disabled=false;}});
      row.append(button);list.append(row);
    }
    if(!companies.length)list.append(element('p','muted','No company accounts yet. Create the first workspace here.'));
  } catch(error){$('#company-error').textContent=error.message;}
}
$('#company-form').addEventListener('submit',async event=>{
  event.preventDefault();const companyForm=event.currentTarget;const button=companyForm.querySelector('[type=submit]');button.disabled=true;$('#company-error').textContent='';
  try{const result=await api('/api/companies','POST',Object.fromEntries(new FormData(companyForm)));showInvite(result);replaceLine(result.line);renderLines();companyForm.reset();await loadCompanies();}
  catch(error){$('#company-error').textContent=error.message;}finally{button.disabled=false;}
});

function loginMfa(enabled) {
  const form=$('#login-form');
  $('#login-credentials').hidden=enabled;$('#login-mfa').hidden=!enabled;
  form.elements.password.disabled=enabled;form.elements.password.value='';
  form.elements.email.disabled=enabled || $('#operator-login').checked;
  $('#operator-login').disabled=enabled;
  form.elements.code.disabled=!enabled;form.elements.code.required=enabled;form.elements.code.value='';
  form.querySelector('[type=submit]').textContent=enabled ? 'Verify & sign in' : 'Sign in';
  $('#login-error').textContent='';
  if(enabled) form.elements.code.focus();else form.elements.password.focus();
}
$('#login-restart').addEventListener('click',()=>loginMfa(false));
async function loadSecurity() {
  $('#security-error').textContent='';
  try {
    const state=await api('/api/account/security');
    $('#security-status').textContent=state.enabled ? `Authenticator enabled. ${state.recoveryCodesRemaining} recovery codes remain.` : state.configured ? (status.enrollmentRequired ? 'Set up Microsoft Authenticator to unlock company data. Your password alone is not enough for this workspace.' : 'Authenticator is not enabled yet. Your current sign-in still works until you complete setup.') : 'Your operator needs to configure secure authenticator storage before setup is available.';
    $('#security-setup').hidden=state.enabled || !state.configured;
    if(state.enabled) {$('#security-confirm').hidden=true;$('#security-key').value='';}
  } catch(error) {$('#security-error').textContent=error.message;}
}
$('#security-setup').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget,button=form.querySelector('button');button.disabled=true;
  $('#security-error').textContent='';
  try {
    const result=await api('/api/account/security/setup','POST',{password:form.elements.password.value});
    $('#security-key').value=result.manualKey;$('#security-confirm').hidden=false;
    $('#security-confirm').elements.code.focus();
  } catch(error) {$('#security-error').textContent=error.message;}
  finally {form.elements.password.value='';button.disabled=false;}
});
$('#security-confirm').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget,button=form.querySelector('button');button.disabled=true;
  $('#security-error').textContent='';
  try {
    const result=await api('/api/account/security/confirm','POST',{code:form.elements.code.value});
    $('#security-codes').value=result.recoveryCodes.join('\n');$('#security-recovery').hidden=false;
    await loadSecurity();$('#security-codes').focus();
  } catch(error) {$('#security-error').textContent=error.message;}
  finally {form.elements.code.value='';button.disabled=false;}
});
$('#security-saved').addEventListener('click',async()=>{$('#security-codes').value='';$('#security-recovery').hidden=true;await loadWorkspace();});
