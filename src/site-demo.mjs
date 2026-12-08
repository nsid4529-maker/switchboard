// Fictional examples: no customer lookup, booking, or message is sent by this demo.
export const scenarios = {
  booking: {
    label:'Book a visit', tag:'Routine enquiry', title:'A service call. Sorted.',
    summary:'Boiler service requested', outcome:'Demo appointment selected', icon:'calendar',
    turns:[
      {speaker:'agent',text:'Hello, you’re speaking with the AI receptionist for Northstar Heating. How can I help?'},
      {speaker:'caller',text:'Hi, I’d like to book a boiler service. Do you cover Walthamstow?'},
      {speaker:'agent',text:'Yes, Walthamstow is in our service area. Is this a routine annual service, or is something not working?'},
      {speaker:'caller',text:'Just the annual service. Thursday morning would be ideal.'},
      {speaker:'agent',text:'I can help with that. Before using an existing customer record, I would send a verification link to the mobile already on file.'},
      {speaker:'caller',text:'That’s fine. I’ve completed the check.'},
      {speaker:'agent',text:'For this example, there’s a Thursday slot at 10 am. Would you like that appointment?'},
      {speaker:'caller',text:'Yes, please. The side gate is the easiest way in.'},
      {speaker:'agent',text:'In a connected workspace, I would confirm the booking with the calendar, save the access note, then confirm the result to you.'},
    ],
    steps:['Enquiry understood','Service area checked','Verification illustrated','Slot selected','Next actions explained'],
    detail:'Thursday · 10:00–10:30', note:'Access note: use the side gate.',
  },
  callback: {
    label:'Request a callback',tag:'Human follow-up',title:'Know when to hand over.',
    summary:'Heat pump quote requested',outcome:'Demo callback prepared',icon:'phone',
    turns:[
      {speaker:'agent',text:'Hello, you’re speaking with the AI receptionist for Northstar Heating. How can I help?'},
      {speaker:'caller',text:'I’m thinking about replacing my boiler with a heat pump. Can you give me a price?'},
      {speaker:'agent',text:'The team would need to understand your property before giving a quote. I can arrange a callback instead of guessing a price.'},
      {speaker:'caller',text:'Great. I’m free after three tomorrow.'},
      {speaker:'agent',text:'Is the callback about a house in Walthamstow, and would you prefer the team to call after 3 pm?'},
      {speaker:'caller',text:'Yes, that’s right.'},
      {speaker:'agent',text:'In this example, the request goes into the callback queue with your preferred time. A member of the team still needs to accept it.'},
    ],
    steps:['Enquiry understood','Pricing boundary applied','Preferred time captured','Team callback prepared'],
    detail:'Preferred time · tomorrow after 15:00',note:'Assignee: office team · awaiting acceptance.',
  },
};
export const exampleRequests=[
  {id:'DEMO-104',name:'Alex Morgan',initials:'AM',request:'Annual boiler service',kind:'appointment',status:'Slot selected',time:'Thu, 10:00',note:'Fictional example · access via the side gate.'},
  {id:'DEMO-103',name:'Jamie Patel',initials:'JP',request:'Heat pump quote',kind:'callback',status:'Callback needed',time:'Tomorrow, 15:00',note:'Fictional example · office team to confirm a suitable time.'},
  {id:'DEMO-102',name:'Sam Taylor',initials:'ST',request:'Service area enquiry',kind:'answered',status:'Question answered',time:'Today, 11:24',note:'Fictional example · service coverage explained from company information.'},
];
export function filterRequests(filter) {return exampleRequests.filter(item=>filter==='all' || item.kind===filter);}
export function progressFor(scenarioKey,visible) {
  const scenario=scenarios[scenarioKey];
  if(!scenario)throw new Error('Unknown demo scenario');
  const count=Math.max(0,Math.min(scenario.turns.length,Number.isFinite(visible)?Math.floor(visible):0));
  return {complete:count===scenario.turns.length,stepsDone:Math.floor(count/scenario.turns.length*scenario.steps.length),percent:Math.round(count/scenario.turns.length*100)};
}
