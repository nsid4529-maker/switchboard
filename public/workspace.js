export function createWorkspace({api,line,replaceLine,refreshLine,loadImport,setBusy,setDirty:notifyDirty}) {
  let dirty=false;
  const setDirty=value=>{dirty=value;notifyDirty(value);};
  const discard=()=>!dirty || window.confirm('Discard unsaved workspace changes?');
  const $=selector=>document.querySelector(selector),node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
  let data=null,customer=null,request=null,offset=0,sequence=0,working=false,calendarSequence=0;
  const base=id=>`/api/lines/${encodeURIComponent(id)}/workspace`;
  const error=message=>{$('#workspace-error').textContent=message;};
  const caption=c=>c.fields.name || c.fields[data?.fields?.[0]?.key] || c.reference;
  function clearForms(){customer=request=null;$('#workspace-customer-form').hidden=true;$('#workspace-request-detail').hidden=true;$('#workspace-customer-appointments').replaceChildren();setDirty(false);}
  async function action(work) {
    if(working)return;working=true;setBusy(true);error('');
    for(const f of $('#workspace-view').querySelectorAll('fieldset'))f.disabled=true;
    try{await work();}catch(e){error(e.message);}
    finally{working=false;setBusy(false);for(const f of $('#workspace-view').querySelectorAll('fieldset'))f.disabled=false;}
  }
  async function calendars(provider) {
    const selected=line()?.id,seq=++calendarSequence;if(!selected)return;
    const form=$('#workspace-calendar-form'),select=form.elements.calendarId;select.replaceChildren(node('option','Choose a calendar'));select.options[0].value='';
    try {
      const path=`/api/calendar/`,query=`?lineId=${encodeURIComponent(selected)}&provider=${provider}`;
      const status=await api(path+'status'+query),list=status.connected ? (await api(path+'calendars'+query)).calendars : [];
      if(seq!==calendarSequence || selected!==line()?.id)return;
      $('#workspace-calendar-state').textContent=status.connected ? 'Account connected. Choose a calendar your company can edit.' : status.configured ? 'Connect your account to check availability and book.' : 'Your operator needs to configure this calendar provider before account connection is available.';
      $('#workspace-calendar-connect').disabled=!status.configured || status.connected;
      for(const c of list){const option=node('option',c.summary || c.id);option.value=c.id;select.append(option);}
      if((line().bookingProvider || 'google')===provider)select.value=line().bookingCalendarId || '';
    }catch(e){if(seq===calendarSequence)error(e.message);}
  }
  async function load({keepPage=false}={}) {
    const id=line()?.id,seq=++sequence;if(!id)return;
    if(!keepPage)offset=0;clearForms();error('');$('#workspace-customers').replaceChildren();$('#workspace-requests').replaceChildren();
    try {
      const result=await api(`${base(id)}?query=${encodeURIComponent($('#workspace-search').elements.query.value)}&offset=${offset}`);
      if(seq!==sequence || id!==line()?.id)return;
      data=result;$('#workspace-body').hidden=false;$('#workspace-message').textContent=`${result.total} customers · Switchboard holds the current records for this line.`;
      $('#workspace-start').hidden=Boolean(result.fields.length);$('#workspace-add').disabled=!result.fields.length;
      $('#workspace-export').href=base(id)+'/export';$('#workspace-prev').disabled=offset===0;$('#workspace-next').disabled=!result.hasMore;
      const list=$('#workspace-customers');
      for(const c of result.customers){const button=node('button',`${caption(c)} · ${c.reference}`,'button quiet workspace-customer');button.type='button';button.addEventListener('click',()=>editCustomer(c));list.append(button);}
      if(!result.customers.length)list.append(node('p','No matching customers. Import a file or add your first customer.','field-help'));
      const requests=(await api(base(id)+'/requests')).requests;if(seq!==sequence || id!==line()?.id)return;
      for(const r of requests){const row=node('div',undefined,'card compact'),button=node('button',r.title,'text-button');button.type='button';button.addEventListener('click',()=>{if(discard())action(()=>showRequest(r));});row.append(button,node('p',`${r.status.replace('_',' ')} · ${r.customerReference || 'Customer not verified or linked'}${r.booking ? ' · Calendar: '+r.booking.status : ''}`,'field-help'));$('#workspace-requests').append(row);}
      if(!requests.length)$('#workspace-requests').append(node('p','No requests yet. Select a customer to create one. Telephone enquiries will appear here after the call.','field-help'));
      const form=$('#workspace-calendar-form'),profile=line();form.elements.provider.value=profile.bookingProvider || 'google';form.elements.service.value=profile.bookingService;form.elements.duration.value=String(profile.bookingDuration);form.elements.start.value=profile.bookingStart;form.elements.end.value=profile.bookingEnd;
      $('#workspace-calendar-rules').textContent=`${profile.timezone} · Booking days ${profile.bookingWeekdays} (Monday 1–Sunday 7) · ${profile.bookingLeadHours} hours’ notice · ${profile.bookingHorizonDays} days ahead. Change these limits in Agent studio.`;
      await calendars(form.elements.provider.value);
      if(seq===sequence && id===line()?.id){$('#workspace-import-slot').append($('#customer-panel'));await loadImport();$('#customer-search').hidden=true;$('#customer-record').hidden=true;}
    }catch(e){if(seq===sequence){$('#workspace-body').hidden=true;error(e.message);$('#workspace-message').textContent=e.status===409 ? 'External CRM lines stay in the separate Connection workflow.' : 'The workspace could not load. Try refreshing.';}}
  }
  function editCustomer(value) {
    if(working || !discard())return;
    customer=value;const form=$('#workspace-customer-form');form.hidden=false;form.elements.phone.value=value?.phone || '';form.elements.phone.readOnly=Boolean(value);
    $('#workspace-customer-title').textContent=value ? caption(value) : 'New customer';$('#workspace-customer-inputs').replaceChildren();$('#workspace-customer-appointments').replaceChildren();
    for(const field of data.fields){const label=node('label',field.label),input=node('textarea');input.name='field:'+field.key;input.rows=2;input.maxLength=1000;input.value=value?.fields[field.key] || '';label.append(input);$('#workspace-customer-inputs').append(label);}
    setDirty(false);
    if(value){const selected=line().id;api(base(selected)+'/customers/'+encodeURIComponent(value.reference)).then(result=>{if(customer?.reference!==value.reference || line()?.id!==selected)return;for(const appointment of result.customer.appointments || [])$('#workspace-customer-appointments').append(node('p',`${appointment.service || 'Appointment'} · ${appointment.status} · ${appointment.start || ''}`,'field-help'));}).catch(e=>error(e.message));}
  }
  async function showRequest(value) {
    const selected=line().id;request=value;$('#workspace-request-detail').hidden=false;
    const form=$('#workspace-request-edit');form.elements.title.value=value.title;form.elements.notes.value=value.notes;form.elements.status.value=value.status;form.elements.customerReference.value=value.customerReference || '';form.elements.customerReference.readOnly=Boolean(value.customerReference);
    $('#workspace-booking-result').textContent=value.booking ? `Last checked calendar result: ${value.booking.status} · ${new Date(value.booking.start).toLocaleString('en-GB',{timeZone:line().timezone})}. Later calendar edits are not synchronised here.` : 'No calendar booking recorded.';
    const book=$('#workspace-book');book.elements.slot.replaceChildren();book.elements.confirmed.checked=false;
    $('#workspace-availability').hidden=book.hidden=Boolean(value.booking) || !value.customerReference;
    if(value.customerReference){const result=await api(base(selected)+'/customers/'+encodeURIComponent(value.customerReference));if(selected!==line()?.id)return;book.elements.name.value=caption(result.customer);book.elements.phone.value=result.customer.phone;book.elements.phone.readOnly=true;}
    setDirty(false);$('#workspace-request-detail').scrollIntoView({behavior:'smooth',block:'start'});
  }
  for(const id of ['workspace-customer-form','workspace-request-form','workspace-request-edit','workspace-calendar-form'])$('#'+id).addEventListener('input',()=>setDirty(true));
  $('#workspace-search').addEventListener('submit',event=>{event.preventDefault();if(discard())action(()=>load());});
  $('#workspace-refresh').addEventListener('click',()=>{if(discard())action(()=>load({keepPage:true}));});
  $('#workspace-prev').addEventListener('click',()=>{if(!discard())return;offset=Math.max(0,offset-50);action(()=>load({keepPage:true}));});
  $('#workspace-next').addEventListener('click',()=>{if(!discard())return;offset+=50;action(()=>load({keepPage:true}));});
  $('#workspace-add').addEventListener('click',()=>editCustomer(null));
  $('#workspace-customer-cancel').addEventListener('click',()=>{if(discard())clearForms();});
  $('#workspace-start').addEventListener('click',()=>action(async()=>{const result=await api(base(line().id)+'/setup','POST',{revision:line().revision});replaceLine(result.line);refreshLine();await load();}));
  $('#workspace-customer-form').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    const form=event.currentTarget,fields=Object.fromEntries(data.fields.map(field=>[field.key,form.elements['field:'+field.key].value])),id=line().id;
    const result=await api(base(id)+'/customers'+(customer ? '/'+encodeURIComponent(customer.reference) : ''),customer?'PUT':'POST',{version:customer?.version || 0,phone:form.elements.phone.value,fields});
    await load({keepPage:true});customer={...result.customer,phone:form.elements.phone.value};$('#workspace-message').textContent='Customer saved. Choose them in the list to continue.';
  });});
  $('#workspace-request-form').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    if(!customer)throw new Error('Choose a saved customer first.');
    const form=event.currentTarget,result=await api(base(line().id)+'/requests','POST',{version:0,customerReference:customer.reference,title:form.elements.title.value,notes:form.elements.notes.value,status:'open'});
    form.reset();await load({keepPage:true});await showRequest(result.request);
  });});
  $('#workspace-request-edit').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    if(!request)throw new Error('Choose a request first.');const form=event.currentTarget;
    const result=await api(base(line().id)+'/requests/'+request.id,'PUT',{version:request.version,title:form.elements.title.value,notes:form.elements.notes.value,status:form.elements.status.value,customerReference:form.elements.customerReference.value.trim()});await load({keepPage:true});await showRequest(result.request);
  });});
  $('#workspace-calendar-form').elements.provider.addEventListener('change',event=>{calendars(event.target.value);});
  $('#workspace-calendar-connect').addEventListener('click',()=>action(async()=>{
    const provider=$('#workspace-calendar-form').elements.provider.value,result=await api(`/api/calendar/connect?lineId=${line().id}&provider=${provider}`,'POST',{}),url=new URL(result.url);
    if(!['https://accounts.google.com','https://login.microsoftonline.com'].includes(url.origin))throw new Error('Unrecognised calendar sign-in address.');setDirty(false);window.location.assign(url.href);
  }));
  $('#workspace-calendar-form').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    const form=event.currentTarget,result=await api('/api/lines/'+line().id,'PUT',{revision:line().revision,bookingProvider:form.elements.provider.value,bookingCalendarId:form.elements.calendarId.value,bookingService:form.elements.service.value,bookingDuration:Number(form.elements.duration.value),bookingStart:form.elements.start.value,bookingEnd:form.elements.end.value,bookingEnabled:true});replaceLine(result.line);refreshLine();setDirty(false);$('#workspace-message').textContent='Appointment settings saved for this workspace. Phone activation is separate.';
  });});
  $('#workspace-availability').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    if(!request)throw new Error('Choose a request.');const result=await api(base(line().id)+'/requests/'+request.id+'/availability','POST',{date:event.currentTarget.elements.date.value});
    const select=$('#workspace-book').elements.slot;select.replaceChildren();for(const slot of result.slots){const option=node('option',slot.label);option.value=slot.token;select.append(option);}$('#workspace-book').elements.confirmed.checked=false;
    $('#workspace-booking-result').textContent=result.slots.length ? 'Choose a time and confirm the customer’s agreement.' : 'No available times on this date. Try another date.';
  });});
  $('#workspace-book').addEventListener('submit',event=>{event.preventDefault();action(async()=>{
    if(!request)throw new Error('Choose a request.');const form=event.currentTarget;
    const result=await api(base(line().id)+'/requests/'+request.id+'/book','POST',{slotToken:form.elements.slot.value,callerName:form.elements.name.value,callbackNumber:form.elements.phone.value,confirmed:form.elements.confirmed.checked});
    await load({keepPage:true});await showRequest(result.request);$('#workspace-booking-result').textContent=result.message;
  });});
  return {load};
}
