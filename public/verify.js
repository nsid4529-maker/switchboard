const token = location.hash.slice(1);
history.replaceState(null, '', '/verify');
const status = document.querySelector('#verify-status');
const button = document.querySelector('#verify-approve');
async function request(confirmed) {
  const res = await fetch('/api/identity/approval', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,confirmed})});
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || 'This link is unavailable.');
  return result;
}
async function load() {
  try {
    const info = await request(false);
    document.querySelector('#verify-company').textContent = info.businessName;
    document.querySelector('#verify-action').textContent = info.action;
    for (const permission of info.permissions) { const li=document.createElement('li'); li.textContent=permission; document.querySelector('#verify-permissions').append(li); }
    document.querySelector('#verify-booking').textContent = info.booking ? 'The receptionist may also check and book the configured appointment service after your agreement.' : 'Appointment booking is not enabled.';
    document.querySelector('#verify-review').hidden = false;
    status.textContent = 'Review the company and access before approving.';
  } catch (error) { status.textContent=error.message; }
}
document.querySelector('#verify-consent').addEventListener('change', event => {button.disabled=!event.target.checked;});
button.addEventListener('click', async () => {
  button.disabled=true;
  try { const result=await request(true); status.textContent=result.message; document.querySelector('#verify-review').hidden=true; }
  catch (error) { status.textContent=error.message; document.querySelector('#verify-review').hidden=true; }
});
load();
