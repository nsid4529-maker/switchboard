// Local-only demonstration harness. Never imported by the production server.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createWorkflowFixture,demoLogin} from '../tests/helpers/crm-workflow-fixture.mjs';

const fixture=createWorkflowFixture({localBrowser:true});
await fixture.onboard();
const call=fixture.call('browser-demo-call'),steps=[];
const read=()=>fixture.tool('customers/read','read_customer_record',{},call);
const pending=await read();assert.equal(pending.body.status,'not_requested');steps.push({step:'Unverified caller',result:'Customer details withheld'});
await fixture.verify(call);steps.push({step:'Private SMS approval',result:'Approved only through the captured private link; no live SMS sent'});
const before=(await read()).body;
const changes={version:before.version,writeVersion:before.writeVersion,confirmed:true,changes:{preference:'Please call after 4 pm'}};
const saved=await fixture.tool('customers/save','save_customer_record',changes,call);assert.equal(saved.body.status,'updated',JSON.stringify(saved));
steps.push({step:'Confirmed contact preference',result:'Real Zoho adapter updated the fictional transport and read it back'});
const retry=await fixture.tool('customers/save','save_customer_record',changes,call);assert.deepEqual(retry.body,saved.body);assert.equal(fixture.transport.state.writes,1);
steps.push({step:'Exact retry',result:'Saved receipt returned; only one CRM update sent'});
const date=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
const offer=await fixture.tool('calendar/availability','check_availability',{date},call);assert.equal(offer.status,200);
const booking=await fixture.tool('calendar/book','book_appointment',{slotToken:offer.body.slots[0].token,callerName:'Alex Demo',callbackNumber:'+447700900001',confirmed:true},call);assert.equal(booking.body.status,'confirmed');
steps.push({step:'Appointment',result:'One fictional calendar event linked to the verified customer reference'});
const after=(await read()).body;
const summary=()=>({fictional:true,externalTraffic:false,company:fixture.company.name,lineId:fixture.line.id,steps,before:before.fields,source:fixture.transport.state.record,after:after.fields,appointments:after.appointments,crmWrites:fixture.transport.state.writes,calendarEvents:fixture.events.size});
const appHandler=fixture.app.server.listeners('request')[0];fixture.app.server.removeAllListeners('request');
fixture.app.server.on('request',(req,res)=>{
 if(req.method==='GET' && req.url==='/__demo/state'){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});return res.end(JSON.stringify(summary(),null,2));}
 if(req.method==='GET' && req.url==='/__demo'){
  const escape=value=>JSON.stringify(value,null,2).replaceAll('&','&amp;').replaceAll('<','&lt;');
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'"});
  return res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Fictional CRM workflow demonstration</title><style>body{font:18px system-ui;max-width:900px;margin:3rem auto;padding:1rem;color:#173e39}pre{white-space:pre-wrap;background:#f1f5f3;padding:1rem;border-radius:12px}a{color:#075b4f}</style><h1>Northstar HVAC Demo</h1><p>Isolated fictional CRM, SMS and calendar. The real application handles login, verification and workflow requests. No real provider traffic.</p><p><a href="/">Open Switchboard workspace</a> · <a href="/__demo/state">Read demonstration evidence</a></p><pre>${escape(summary())}</pre></html>`);
 }
 return appHandler(req,res);
});
const port=Number(process.env.CRM_DEMO_PORT||4344);fixture.app.server.listen(port,'127.0.0.1');await once(fixture.app.server,'listening');
const url=`http://127.0.0.1:${fixture.app.server.address().port}`;fixture.app.customers.baseUrl=url;
console.log(JSON.stringify({url,demo:url+'/__demo',login:demoLogin,lineId:fixture.line.id,crmWrites:fixture.transport.state.writes,calendarEvents:fixture.events.size},null,2));
async function close(){fixture.app.server.closeAllConnections();await new Promise(resolve=>fixture.app.server.close(resolve));await fixture.close();process.exit(0);}
process.on('SIGINT',close);process.on('SIGTERM',close);
