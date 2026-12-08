// Fictional, local-only fixture. All telephone/calendar providers are in memory.
import {createApp} from '../server.mjs';
import {Store} from '../src/store.mjs';
const store=new Store(':memory:',{seed:false});
let remote={phoneNumber:'+447700900111',fallbackNumber:'+447700900222',paused:false,hasWebhook:false,agents:[{agentId:'fictional-agent',version:0}]};
const events=new Map();
const provider={getRouting:async()=>({...remote}),setRouting:async(_,input)=>{remote={...remote,...input};},listVoices:async()=>[],listNumbers:async()=>[],verifyWebhook:()=>false};
const calendar={listCalendars:async()=>[{id:'demo-calendar',name:'Fictional service visits',timezone:'Europe/London'}],busy:async()=>[],getEvent:async(_,id)=>events.get(id)||null,insertEvent:async(_,event)=>{events.set(event.id,{...event,status:'confirmed'});return events.get(event.id);}};
const app=createApp({store,provider,calendar,smsSender:{configured:true,send:async()=>({status:'delivered',providerId:'SM'+'0'.repeat(32)}),delivery:async()=>({status:'delivered',providerId:'SM'+'0'.repeat(32)})},googleConnection:{configured:true,connected:true},env:{HOST:'127.0.0.1',RETELL_API_KEY:'fictional-local-only'}});
const line=store.create({name:'Northstar HVAC · local simulation',businessName:'Northstar HVAC Demo',services:'Fictional boiler service appointments and callback requests.',phoneNumber:remote.phoneNumber,ownerAlertNumber:'+447700900222',bookingEnabled:true,bookingCalendarId:'demo-calendar',bookingLeadHours:0,bookingWeekdays:'1,2,3,4,5,6,7',customerFields:[{key:'name',source:'Name',label:'Name',readable:true,writable:false}],customerReferenceColumn:'Reference',customerPhoneColumn:'Mobile'});
store.setPrepared(line.id,{agentId:'fictional-agent',version:0,revision:line.revision});store.setLive(line.id);
store.recordCall({event:'call_ended',call:{call_id:'fictional-expired-call',agent_id:'fictional-agent',call_type:'phone_call',direction:'inbound',call_status:'ended',end_timestamp:Date.now()-40*86400000,call_analysis:{call_summary:'Disposable fictional call for retention testing.'}}});
const customer=app.workspace.saveCustomer(line.id,null,{version:0,phone:'+447700900333',fields:{name:'Alex Demo'}},'operator');
app.workspace.saveRequest(line.id,null,{version:0,customerReference:customer.reference,title:'Boiler service — confirm access arrangements',notes:'Fictional callback for testing only.',status:'open',assignee:'Service desk',callbackStatus:'pending',callbackDueAt:new Date(Date.now()-3600000).toISOString(),callbackOutcome:''},'operator');
app.routing.save(line.id,{version:0,mode:'direct',fallbackNumber:remote.fallbackNumber},'operator');
app.operations.recordFailure(line.id,{code:'calendar_uncertain',operationId:'fictional-calendar-demo'});
const port=Number(process.env.OPERATIONS_DEMO_PORT || 4345);
app.server.listen(port,'127.0.0.1',()=>console.log(`Fictional operations demo: http://127.0.0.1:${port} — no real calls, messages or calendar changes.`));
async function close(){await app.operationNotifications.stop();await app.email.stop();await app.sms.stop();await app.ownerAlerts.stop();await app.handoffNotes.stop();app.server.closeAllConnections();app.server.close(()=>{store.close();process.exit(0);});}
process.on('SIGINT',close);process.on('SIGTERM',close);
