// Local synthetic workspace only. Never load .env or inherit provider credentials.
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {createApp} from '../server.mjs';
import {Store} from '../src/store.mjs';
import {AppError} from '../src/validation.mjs';
import surveying from '../src/products/surveying.mjs';
import removals from '../src/products/removals.mjs';
import accounting from '../src/products/accounting.mjs';

export async function startProductsPreview({port=Number(process.env.PRODUCTS_DEMO_PORT || 4350)}={}) {
  if(!Number.isInteger(port) || port<0 || port>65535)throw new Error('Use a valid local preview port.');
  const products=[surveying,removals,accounting],store=new Store(':memory:',{seed:false}),events=new Map();
  const blocked=async()=>{throw new AppError(503,'This synthetic preview cannot place calls, send messages or connect providers.');};
  const calendars=products.map(product=>({id:`demo-${product.id}`,name:`${product.name} — simulated calendar`,timezone:'Europe/London'}));
  const checkCalendar=id=>{if(!calendars.some(calendar=>calendar.id===id))throw new AppError(400,'Choose a simulated preview calendar.');};
  const calendar={
    listCalendars:async()=>calendars,
    busy:async id=>{checkCalendar(id);return [...events.values()].filter(event=>event.calendarId===id).map(event=>({start:Date.parse(event.start.dateTime),end:Date.parse(event.end.dateTime)}));},
    getEvent:async(id,eventId)=>{checkCalendar(id);return events.get(`${id}:${eventId}`)||null;},
    insertEvent:async(id,event)=>{checkCalendar(id);const saved={...event,calendarId:id,status:'confirmed'};events.set(`${id}:${event.id}`,saved);return saved;},
  };
  const provider={listVoices:async()=>[],listNumbers:async()=>[],verifyWebhook:()=>false,prepare:blocked,activate:blocked,createWebCall:blocked,getRouting:blocked,setRouting:blocked};
  const app=createApp({store,provider,calendar,
    googleConnection:{configured:true,connected:true,redirectUri:'',begin:blocked,disconnect:()=>{}},
    smsSender:{configured:false,send:blocked,delivery:blocked},
    env:{HOST:'127.0.0.1'},
  });
  let closing;
  const close=()=>closing??=(async()=>{
    await Promise.all([app.operationNotifications,app.email,app.sms,app.ownerAlerts,app.handoffNotes].map(worker=>worker.stop()));
    if(app.server.listening){app.server.closeAllConnections();await new Promise((resolve,reject)=>app.server.close(error=>error?reject(error):resolve()));}
    store.close();
  })();
  try {
    const lines=products.map(product=>{
      const line=store.create({...product.profile,name:`${product.name} · demo`,businessName:`Example ${product.id} company — fictional`,
        bookingEnabled:true,bookingCalendarId:`demo-${product.id}`,bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7',
        customerReferenceColumn:'Reference',customerPhoneColumn:'Mobile',customerFields:[
          {key:'name',source:'Name',label:'Name',readable:true,writable:false},
          {key:'email',source:'Email',label:'Email',readable:true,writable:false},
          {key:'preference',source:'Preference',label:'Contact preference',readable:true,writable:true},
        ],emailMode:'disabled',smsEnabled:false,
      });
      const customer=app.workspace.saveCustomer(line.id,null,{version:0,phone:product.sample.callbackNumber,fields:{name:product.sample.callerName,email:`${product.id}@example.test`,preference:'Requested callback'}},'operator');
      app.workspace.saveRequest(line.id,null,{version:0,customerReference:customer.reference,title:`${product.name} — sample enquiry`,notes:'Synthetic enquiry for the local MVP preview. No call or message has been sent.',status:'open',intakeAnswers:product.sample.answers,assignee:'Demo office team',callbackStatus:'pending',callbackDueAt:new Date(Date.now()+3600000).toISOString(),callbackOutcome:''},'operator');
      return line;
    });
    app.server.listen(port,'127.0.0.1');
    await once(app.server,'listening');
    return {app,lines,events,close,url:`http://127.0.0.1:${app.server.address().port}`};
  } catch(error){await close();throw error;}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const preview=await startProductsPreview();
  console.log(`Switchboard product MVP preview: ${preview.url} — synthetic data and simulated calendars only; no real calls, messages or calendar changes. Data is discarded on exit.`);
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await preview.close();process.exit(0);});
}
