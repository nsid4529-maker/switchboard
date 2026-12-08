import { isIP } from 'node:net';
import { supportedNumber } from './sms.mjs';
import { escalationDefaults, escalationFields, escalationActions } from './escalation.mjs';

export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const editableFields = [
  'emailMode', 'emailProvider', 'emailInformation', 'name', 'businessName', 'phoneNumber', 'greeting', 'services', 'serviceArea', 'demoDataset',
  'businessHours', 'timezone', 'tone', 'language', 'voiceId', 'responseSpeed',
  'customerRecordsEnabled', 'customerCreateEnabled', 'customerReferenceColumn', 'customerPhoneColumn', 'customerFields', 'customerUpdatesEnabled', 'smsEnabled', 'ownerAlertNumber', 'bookingEnabled', 'approvedBookingEnabled', 'bookingProvider', 'bookingCalendarId', 'bookingService', 'bookingDuration', 'bookingStart', 'bookingEnd', 'bookingWeekdays', 'bookingLeadHours', 'bookingHorizonDays',
  'interruptionSensitivity', 'instructions', 'escalationPhone', 'warmTransfer', 'workflow', 'workflowGoal', 'intakeFields', 'knowledgeText', 'knowledgeUrls',
  ...Object.keys(escalationDefaults),
];

export const emailDefaults = {emailMode:'disabled', emailProvider:'google', emailInformation:''};

export const bookingDefaults = { bookingProvider:'google', bookingEnabled: false, approvedBookingEnabled: false, bookingCalendarId: '', bookingService: 'Consultation', bookingDuration: 30, bookingStart: '09:00', bookingEnd: '17:00', bookingWeekdays: '1,2,3,4,5', bookingLeadHours: 24, bookingHorizonDays: 30 };

export const customerDefaults = {customerRecordsEnabled:false, customerCreateEnabled:false, customerReferenceColumn:'', customerPhoneColumn:'', customerFields:[]};

export const workflowDefaults = { ...emailDefaults, ...customerDefaults, customerUpdatesEnabled: false, demoDataset: '', workflowGoal: '', intakeFields: [], smsEnabled: false, ownerAlertNumber: '', warmTransfer: true, ...escalationDefaults };

const limits = { emailInformation:8000, customerReferenceColumn:80, customerPhoneColumn:80, workflowGoal: 1000, bookingCalendarId: 256, bookingService: 120, name: 80, businessName: 120, greeting: 500, services: 2000,
  serviceArea: 800, businessHours: 800, timezone: 80, voiceId: 120, instructions: 4000,
  phoneNumber: 16, escalationPhone: 16, ownerAlertNumber: 16, knowledgeText: 16000, knowledgeUrls: 10000 };
const choices = { emailMode:['disabled','simulated','live'], emailProvider:['google','microsoft'], bookingProvider:['google','microsoft'], tone: ['warm', 'professional', 'concise'], language: ['en-GB', 'en-US'],
  demoDataset: ['', 'hvac'],
  ...Object.fromEntries(Object.values(escalationFields).map(field => [field, escalationActions])),
  workflow: ['receptionist', 'custom_workflow', 'removals_enquiry', 'service_enquiry', 'installation_quote', 'callback'] };

export function validateProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'Send a settings object.');
  const result = {};
  for (const field of editableFields) {
    const value = input[field] === undefined ? bookingDefaults[field] ?? workflowDefaults[field] ?? (['knowledgeText', 'knowledgeUrls'].includes(field) ? '' : undefined) : input[field];
    if (field === 'customerFields') {
      if (!Array.isArray(value) || value.length > 20) throw new AppError(400, 'Map up to twenty customer fields.');
      const seen = new Set(), sources = new Set();
      result[field] = value.map(item => {
        if (!item || typeof item !== 'object' || !/^[a-z][a-z0-9_]{0,39}$/.test(item.key) || ['constructor','prototype','__proto__'].includes(item.key) || seen.has(item.key) || sources.has(item.source)) throw new AppError(400, 'Customer fields need unique safe keys and source columns.');
        for (const key of ['source','label']) if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 80 || /[\u0000-\u001f]/.test(item[key]) || ['constructor','prototype','__proto__'].includes(item[key])) throw new AppError(400, 'Customer columns and labels need short plain text.');
        if (typeof item.readable !== 'boolean' || typeof item.writable !== 'boolean' || (item.writable && !item.readable)) throw new AppError(400, 'Editable customer fields must also be readable.');
        seen.add(item.key); sources.add(item.source);
        return {key:item.key, source:item.source, label:item.label.trim(), readable:item.readable, writable:item.writable};
      });
    } else if (field === 'intakeFields') {
      if (!Array.isArray(value) || value.length > 12) throw new AppError(400, 'Add up to twelve intake fields.');
      const seen = new Set();
      result[field] = value.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(item.key) || seen.has(item.key)) throw new AppError(400, 'Intake fields need unique keys using lowercase letters, numbers and underscores.');
        seen.add(item.key);
        for (const [key,max] of [['label',80],['question',300]]) {
          if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(item[key])) throw new AppError(400, `Invalid intake ${key}.`);
        }
        if (typeof item.required !== 'boolean') throw new AppError(400, 'Intake required must be true or false.');
        return {key:item.key, label:item.label.trim(), question:item.question.trim(), required:item.required};
      });
    } else if (['customerRecordsEnabled', 'customerCreateEnabled', 'customerUpdatesEnabled', 'smsEnabled', 'warmTransfer', 'bookingEnabled', 'approvedBookingEnabled'].includes(field)) {
      if (typeof value !== 'boolean') throw new AppError(400, `Invalid ${field} switch.`);
      result[field] = value;
    } else if (['bookingDuration', 'bookingLeadHours', 'bookingHorizonDays', 'unansweredQuestionLimit'].includes(field)) {
      const [min,max] = {bookingDuration:[15,120],bookingLeadHours:[0,168],bookingHorizonDays:[1,60],unansweredQuestionLimit:[1,5]}[field];
      if (!Number.isInteger(value) || value < min || value > max || (field === 'bookingDuration' && value % 15)) throw new AppError(400, `Invalid ${field}.`);
      result[field] = value;
    } else if (field === 'responseSpeed' || field === 'interruptionSensitivity') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
        throw new AppError(400, `${field} must be between 0 and 1.`);
      result[field] = value;
    } else {
      if (typeof value !== 'string' || value.length > (limits[field] ?? 40) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))
        throw new AppError(400, `Invalid ${field}.`);
      result[field] = value.trim();
      if (choices[field] && !choices[field].includes(result[field])) throw new AppError(400, `Invalid ${field}.`);
    }
  }
  for (const field of ['name', 'businessName', 'services']) {
    if (!result[field]) throw new AppError(400, `${field} cannot be empty.`);
  }
  for (const field of ['phoneNumber', 'escalationPhone']) {
    if (result[field] && !/^\+[1-9]\d{7,14}$/.test(result[field]))
      throw new AppError(400, `${field} must use international format, such as +442012345678.`);
  }
  if (result.ownerAlertNumber && !supportedNumber(result.ownerAlertNumber))
    throw new AppError(400, 'The owner alert number must be a UK mobile (+447…) or North American number in international format.');
  if (result.ownerAlertNumber && result.ownerAlertNumber === result.phoneNumber)
    throw new AppError(400, 'Alerts must go to the owner’s own mobile, not to this line.');
  if (!result.ownerAlertNumber && Object.values(escalationFields).some(field => result[field] === 'urgent_alert'))
    throw new AppError(400, 'Add an owner alert mobile before choosing an urgent owner alert.');
  if (result.phoneNumber && result.phoneNumber === result.escalationPhone)
    throw new AppError(400, 'The handoff number must be different from this line.');
  if (result.demoDataset && ((result.demoDataset !== 'hvac' && (result.phoneNumber || result.smsEnabled || result.bookingEnabled)) || result.escalationPhone || result.ownerAlertNumber || result.approvedBookingEnabled))
    throw new AppError(400, 'Enterprise demos use browser practice and fictional records only. Clear phone, transfer and alert numbers and disable SMS and calendar bookings.');
  if (result.customerFields.length || result.customerRecordsEnabled) {
    if (!result.customerReferenceColumn || !result.customerPhoneColumn || result.customerReferenceColumn === result.customerPhoneColumn || !result.customerFields.length || result.customerFields.some(f => [result.customerReferenceColumn,result.customerPhoneColumn].includes(f.source))) throw new AppError(400, 'Map distinct reference and verification-mobile columns, plus at least one customer field.');
    if (result.demoDataset) throw new AppError(400, 'Use a separate non-demo line for imported customer records.');
  }
  if (result.customerCreateEnabled && (!result.customerRecordsEnabled || !result.customerFields.some(f=>f.writable))) throw new AppError(400, 'New customer creation needs customer access and at least one editable field.');
  if (result.customerRecordsEnabled && result.approvedBookingEnabled) throw new AppError(400, 'Imported customers currently support standard appointments only.');
  if (result.customerUpdatesEnabled && result.demoDataset !== 'hvac') throw new AppError(400, 'Customer updates currently support the fictional HVAC records only.');
  if (result.demoDataset === 'hvac' && result.bookingEnabled && !result.customerUpdatesEnabled) throw new AppError(400, 'Enable HVAC customer updates to link appointments to their records.');
  try { new Intl.DateTimeFormat('en', { timeZone: result.timezone }); }
  catch { throw new AppError(400, 'Choose a valid timezone, such as Europe/London.'); }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(result.bookingStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(result.bookingEnd) || result.bookingStart >= result.bookingEnd) throw new AppError(400, 'Booking hours must start and end on the same day.');
  if (!/^[1-7](,[1-7])*$/.test(result.bookingWeekdays)) throw new AppError(400, 'Use weekday numbers 1 to 7, separated by commas.');
  result.bookingWeekdays = [...new Set(result.bookingWeekdays.split(','))].sort().join(',');
  if (result.bookingEnabled && (!result.bookingCalendarId || !result.bookingService)) throw new AppError(400, 'Choose a calendar and service before enabling bookings.');
  if (result.workflow === 'custom_workflow' && !result.workflowGoal) throw new AppError(400, 'Describe the goal for this custom workflow.');
  const urls = result.knowledgeUrls.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (urls.length > 5) throw new AppError(400, 'Add up to five website pages, one URL per line.');
  for (const value of urls) {
    let url;
    try { url = new URL(value); } catch { throw new AppError(400, 'Knowledge pages must be valid public HTTPS URLs.'); }
    const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.port || isIP(hostname) || !hostname.includes('.') || /(?:^|\.)(localhost|local|internal|test|invalid)$/.test(hostname))
      throw new AppError(400, 'Knowledge pages must use public HTTPS domains, without login details, ports or IP addresses.');
  }
  result.knowledgeUrls = [...new Set(urls)].join('\n');
  return result;
}

export function defaultProfile(name = 'New phone line', businessName = 'Your business') {
  return {
    ...bookingDefaults, ...workflowDefaults, intakeFields: [], name, businessName, phoneNumber: '', greeting: '',
    services: 'Add your approved services here',
    serviceArea: 'London', businessHours: 'Monday–Friday, 9am–5pm', timezone: 'Europe/London',
    tone: 'warm', language: 'en-GB', voiceId: '', responseSpeed: 0.7,
    interruptionSensitivity: 0.8, instructions: '', escalationPhone: '', workflow: 'receptionist', knowledgeText: '', knowledgeUrls: '',
  };
}

