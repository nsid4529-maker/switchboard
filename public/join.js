const token=window.location.hash.slice(1);
window.history.replaceState(null,'','/join');
const form=document.querySelector('#join-form'), error=document.querySelector('#join-error');
async function post(path,data) {
  const response=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const result=await response.json();
  if(!response.ok) throw new Error(result.error || 'Setup could not complete. Try again.');
  return result;
}
try {
  const invitation=await post('/api/accounts/invite',{token});
  document.querySelector('#join-title').textContent=`Welcome to ${invitation.companyName}.`;
  document.querySelector('#join-description').textContent='Choose your company workspace password. This link works once. If you already have an account, saving a new password ends its previous sessions.';
  document.querySelector('#join-email').value=invitation.email;form.hidden=false;
} catch(failure) {document.querySelector('#join-description').textContent='Ask your operator for a new setup link.';error.textContent=failure.message;}
form.addEventListener('submit',async event=>{
  event.preventDefault();error.textContent='';
  if(form.elements.password.value!==form.elements.confirm.value){error.textContent='The passwords do not match.';return;}
  const button=form.querySelector('button');button.disabled=true;
  try {await post('/api/accounts/accept',{token,password:form.elements.password.value});window.location.replace('/');}
  catch(failure){error.textContent=failure.message;button.disabled=false;}
});
