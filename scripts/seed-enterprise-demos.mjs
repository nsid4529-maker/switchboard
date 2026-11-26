import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultProfile, validateProfile } from '../src/validation.mjs';

const profiles = JSON.parse(readFileSync(new URL('../examples/enterprise-profiles.json', import.meta.url)));
const notesFor = dataset => JSON.parse(readFileSync(new URL(`../examples/brains/${dataset}.json`, import.meta.url)));

export async function seedDemos(base, { password = '', prepare = false } = {}) {
  const origin = new URL(base);
  assert.ok(origin.protocol === 'https:' || (origin.protocol === 'http:' && ['127.0.0.1','localhost'].includes(origin.hostname)), 'Use HTTPS or loopback for the admin API.');
  assert.equal(origin.pathname, '/'); assert.equal(origin.search, ''); assert.equal(origin.hash, '');
  assert.equal(origin.username, ''); assert.equal(origin.password, '');
  let cookie = '';
  async function api(path, method = 'GET', input) {
    const response = await fetch(origin.origin + path, {method,headers:{...(cookie?{Cookie:cookie}:{}),...(input===undefined?{}:{'Content-Type':'application/json'})},...(input===undefined?{}:{body:JSON.stringify(input)}),redirect:'error',signal:AbortSignal.timeout(120000)});
    const result = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${result.error || response.status}`);
    if (path === '/api/login') cookie = response.headers.get('set-cookie').split(';')[0];
    return result;
  }
  await api('/api/login','POST',{password});
  const before = (await api('/api/lines')).lines;
  const result = [];
  for (const profile of profiles) {
    validateProfile({...defaultProfile(),...profile});
    const matches = (await api('/api/lines')).lines.filter(line => line.name === profile.name);
    assert.ok(matches.length <= 1, 'Duplicate demo names need operator review.');
    let line = matches[0];
    if (!line) line = (await api('/api/lines','POST',{name:profile.name,businessName:profile.businessName})).line;
    assert.ok(!line.live && !line.phoneNumber, 'Never replace a live or numbered profile with a demo.');
    if (line.revision === 1 && !line.demoDataset) line = (await api(`/api/lines/${line.id}`,'PUT',{...profile,revision:line.revision})).line;
    for (const [key,value] of Object.entries(profile)) assert.deepEqual(line[key],value, `Saved ${profile.demoDataset} settings differ at ${key}; preserve operator changes.`);
    let brain = await api(`/api/lines/${line.id}/brain`);
    for (const entry of notesFor(profile.demoDataset)) {
      const existing = brain.entries.find(item => item.title === entry.title);
      if (existing) for (const [key,value] of Object.entries(entry)) assert.deepEqual(existing[key],value, `Saved note differs: ${entry.title}; preserve operator changes.`);
      else {
        const saved=await api(`/api/lines/${line.id}/brain/entries`,'POST',{...entry,lineRevision:line.revision});
        line=saved.line;brain.entries.push(saved.entry);
      }
    }
    if (prepare) line=(await api(`/api/lines/${line.id}/prepare`,'POST',{revision:line.revision})).line;
    result.push({dataset:profile.demoDataset,lineId:line.id,name:line.name,revision:line.revision,brainRevision:line.brainRevision,notes:brain.entries.length,preparedAgentId:line.prepared?.agentId || null});
  }
  const after=(await api('/api/lines')).lines;
  for (const old of before.filter(line=>!profiles.some(profile=>profile.name===line.name))) assert.deepEqual(after.find(line=>line.id===old.id),old,'An unrelated profile changed.');
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--self-test')) {
    assert.equal(profiles.length,2);
    for (const profile of profiles) {
      const valid=validateProfile({...defaultProfile(),...profile});
      assert.equal(valid.phoneNumber,'');assert.equal(valid.smsEnabled,false);
      const notes=notesFor(profile.demoDataset);assert.equal(notes.length,28);
      assert.equal(new Set(notes.map(note=>note.title)).size,notes.length);
      assert.ok(notes.filter(note=>note.status==='approved'&&note.audience==='caller').reduce((n,note)=>n+note.content.length,0)<64000);
    }
    console.log('Two demo profiles and 56 scoped notes validated.');
  } else {
    const envFile=new URL('../.env',import.meta.url);
    if(existsSync(envFile))process.loadEnvFile(fileURLToPath(envFile));
    const base=process.argv[2];assert.ok(base,'Usage: node scripts/seed-enterprise-demos.mjs https://your-app.example [--prepare]');
    console.log(JSON.stringify(await seedDemos(base,{password:process.env.ADMIN_PASSWORD||'',prepare:process.argv.includes('--prepare')}),null,2));
  }
}
