import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {randomBytes,createCipheriv} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,stat,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createEncryptedBackup,restoreEncryptedBackup,verifyEncryptedBackup} from '../src/backup.mjs';
import {spawnSync} from 'node:child_process';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'switchboard-backup-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source.sqlite'),archive=join(root,'archive.swbk'),restored=join(root,'restored.sqlite'),key=randomBytes(32).toString('hex');
  const db=new DatabaseSync(source);db.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE records(id TEXT PRIMARY KEY,value TEXT NOT NULL);');
  db.prepare('INSERT INTO records VALUES(?,?)').run('demo-1','Fictional customer — no real data');
  t.after(()=>db.close());return {root,source,archive,restored,key,db};
}
test('encrypted online backup restores committed WAL data with integrity and private file permissions',async t=>{
  const f=await fixture(t);assert.ok((await stat(f.source+'-wal')).size>0);
  const result=await createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key});assert.equal(result.encrypted,true);
  assert.equal((await stat(f.archive)).mode&0o777,0o600);assert.ok(!(await readFile(f.archive)).includes(Buffer.from('Fictional customer')));
  f.db.prepare('INSERT INTO records VALUES(?,?)').run('after-backup','Must not be in restored snapshot');
  const restored=await restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:f.key});assert.equal(restored.authenticated,true);assert.equal(restored.integrity,'ok');assert.equal((await stat(f.restored)).mode&0o777,0o600);
  const db=new DatabaseSync(f.restored);try{assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n,1);assert.equal(db.prepare('SELECT value FROM records WHERE id=?').get('demo-1').value,'Fictional customer — no real data');}finally{db.close();}
  assert.ok(!(await readdir(f.root)).some(name=>name.startsWith('.switchboard-')));
});
test('wrong keys, tampering and truncated archives never publish plaintext and clean temporary files',async t=>{
  const f=await fixture(t);await createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key});
  await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:randomBytes(32).toString('hex')}));
  await assert.rejects(stat(f.restored),{code:'ENOENT'});
  const bytes=await readFile(f.archive);bytes[25]^=1;await writeFile(f.archive,bytes);
  await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:f.key}));
  await assert.rejects(stat(f.restored),{code:'ENOENT'});await writeFile(f.archive,bytes.subarray(0,20));
  await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:f.key}));
  assert.ok(!(await readdir(f.root)).some(name=>name.startsWith('.switchboard-')));
});
test('existing files and symlinks are never replaced, and invalid keys do not create backup files',async t=>{
  const f=await fixture(t);await createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key});
  const before=await readFile(f.archive);await assert.rejects(createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key}),/already exists/);assert.deepEqual(await readFile(f.archive),before);
  await writeFile(f.restored,'Existing destination');await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:f.key}),/already exists/);assert.equal(await readFile(f.restored,'utf8'),'Existing destination');
  const alias=join(f.root,'alias.sqlite');await symlink(f.restored,alias);await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:alias,key:f.key}),/already exists/);
  const invalid=join(f.root,'invalid.swbk');await assert.rejects(createEncryptedBackup({databasePath:f.source,outputPath:invalid,key:'short'}),/64 hexadecimal/);await assert.rejects(stat(invalid),{code:'ENOENT'});
});

test('authenticated content must still be a valid SQLite database, and failed sources leave no partial backup',async t=>{
  const f=await fixture(t),header=Buffer.concat([Buffer.from('SWBK001\n'),randomBytes(12)]),cipher=createCipheriv('aes-256-gcm',Buffer.from(f.key,'hex'),header.subarray(8));cipher.setAAD(header);
  await writeFile(f.archive,Buffer.concat([header,cipher.update(Buffer.from('Authenticated but not a database')),cipher.final(),cipher.getAuthTag()]));
  await assert.rejects(restoreEncryptedBackup({backupPath:f.archive,databasePath:f.restored,key:f.key}));
  await assert.rejects(stat(f.restored),{code:'ENOENT'});
  const missing=join(f.root,'missing.sqlite'),output=join(f.root,'failed.swbk');
  await assert.rejects(createEncryptedBackup({databasePath:missing,outputPath:output,key:f.key}));
  await assert.rejects(stat(output),{code:'ENOENT'});assert.ok(!(await readdir(f.root)).some(name=>name.startsWith('.switchboard-')));
});

test('verification restores privately then removes all plaintext on success and authentication failure',async t=>{
  const f=await fixture(t);await createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key});
  const before=await readFile(f.archive),files=(await readdir(f.root)).sort();
  const result=await verifyEncryptedBackup({backupPath:f.archive,workDirectory:f.root,key:f.key});
  assert.equal(result.verified,true);assert.equal(result.authenticated,true);assert.equal(result.integrity,'ok');
  assert.deepEqual((await readdir(f.root)).sort(),files);assert.deepEqual(await readFile(f.archive),before);
  await assert.rejects(verifyEncryptedBackup({backupPath:f.archive,workDirectory:f.root,key:randomBytes(32).toString('hex')}));
  assert.deepEqual((await readdir(f.root)).sort(),files);
  const damaged=Buffer.from(before);damaged[25]^=1;await writeFile(f.archive,damaged);
  await assert.rejects(verifyEncryptedBackup({backupPath:f.archive,workDirectory:f.root,key:f.key}));
  assert.deepEqual((await readdir(f.root)).sort(),files);
});

test('operator verification CLI emits only result metadata and fails nonzero without leaking secrets',async t=>{
  const f=await fixture(t);await createEncryptedBackup({databasePath:f.source,outputPath:f.archive,key:f.key});
  const cli=new URL('../scripts/backup.mjs',import.meta.url);
  const run=key=>spawnSync(process.execPath,[cli.pathname,'verify',f.archive,f.root],{env:{...process.env,BACKUP_ENCRYPTION_KEY:key},encoding:'utf8'});
  const ok=run(f.key);assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(Object.keys(JSON.parse(ok.stdout)).sort(),['action','authenticated','bytes','format','integrity','verified']);
  assert.equal(JSON.parse(ok.stdout).verified,true);
  const bad=run('invalid-secret');assert.equal(bad.status,1);assert.equal(bad.stdout,'');
  for(const result of [ok,bad])for(const value of [f.key,f.archive,f.root,'invalid-secret','Fictional customer'])assert.ok(!(result.stdout+result.stderr).includes(value));
  assert.ok(!(await readdir(f.root)).some(name=>name.startsWith('.switchboard-')));
});
