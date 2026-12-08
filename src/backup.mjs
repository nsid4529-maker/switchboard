import { DatabaseSync, backup } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, link, lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

const magic=Buffer.from('SWBK001\n'),headerSize=20,tagSize=16;
function encryptionKey(value) {
  if(typeof value!=='string' || !/^[a-fA-F0-9]{64}$/.test(value))throw new Error('Use a separate BACKUP_ENCRYPTION_KEY containing exactly 64 hexadecimal characters.');
  return Buffer.from(value,'hex');
}
async function newDestination(path) {
  try {await lstat(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  throw new Error('The destination already exists. Choose a new path; existing files are never replaced.');
}
async function syncFile(path) {const handle=await open(path,'r');try{await handle.sync();}finally{await handle.close();}}
async function install(source,destination) {
  await syncFile(source);
  // A same-filesystem hard link publishes a complete file without a check/rename overwrite race.
  await link(source,destination);
  const directory=await open(dirname(destination),'r');try{await directory.sync();}finally{await directory.close();}
}
function checkDatabase(path) {
  const db=new DatabaseSync(path,{readOnly:true,enableExtension:false,timeout:5000});
  try {
    const rows=db.prepare('PRAGMA integrity_check').all();
    if(rows.length!==1 || Object.values(rows[0])[0]!=='ok')throw new Error('The database did not pass its integrity check.');
  } finally {db.close();}
}

export async function createEncryptedBackup({databasePath,outputPath,key}) {
  const secret=encryptionKey(key),destination=resolve(outputPath),source=resolve(databasePath);
  let temp,db;
  try {
    await newDestination(destination);
    temp=await mkdtemp(join(dirname(destination),'.switchboard-backup-'));await chmod(temp,0o700);
    const snapshot=join(temp,'snapshot.sqlite'),encrypted=join(temp,'encrypted.backup');
    const file=await open(snapshot,'wx',0o600);await file.close();
    db=new DatabaseSync(source,{readOnly:true,enableExtension:false,timeout:5000});
    await backup(db,snapshot);db.close();db=null;
    checkDatabase(snapshot);
    const header=Buffer.concat([magic,randomBytes(12)]),cipher=createCipheriv('aes-256-gcm',secret,header.subarray(magic.length));cipher.setAAD(header);
    const out=await open(encrypted,'wx',0o600);try{await out.writeFile(header);}finally{await out.close();}
    await pipeline(createReadStream(snapshot),cipher,createWriteStream(encrypted,{flags:'a',mode:0o600}));
    const tag=await open(encrypted,'a');try{await tag.writeFile(cipher.getAuthTag());}finally{await tag.close();}
    await install(encrypted,destination);
    return {format:'SWBK001',encrypted:true,bytes:(await lstat(destination)).size};
  } finally {db?.close();secret.fill(0);if(temp)await rm(temp,{recursive:true,force:true});}
}

export async function restoreEncryptedBackup({backupPath,databasePath,key}) {
  const secret=encryptionKey(key),source=resolve(backupPath),destination=resolve(databasePath);
  let temp,handle;
  try {
    await newDestination(destination);
    handle=await open(source,'r');const size=(await handle.stat()).size;
    if(size<=headerSize+tagSize)throw new Error('The backup format is invalid or incomplete.');
    const header=Buffer.alloc(headerSize),tag=Buffer.alloc(tagSize);
    const first=await handle.read(header,0,headerSize,0),last=await handle.read(tag,0,tagSize,size-tagSize);
    if(first.bytesRead!==headerSize || last.bytesRead!==tagSize || !header.subarray(0,magic.length).equals(magic))throw new Error('The backup format is invalid or incomplete.');
    temp=await mkdtemp(join(dirname(destination),'.switchboard-restore-'));await chmod(temp,0o700);
    const restored=join(temp,'restored.sqlite'),decipher=createDecipheriv('aes-256-gcm',secret,header.subarray(magic.length));decipher.setAAD(header);decipher.setAuthTag(tag);
    // Decrypted bytes remain private until the authentication tag and SQLite check both pass.
    await pipeline(handle.createReadStream({start:headerSize,end:size-tagSize-1,autoClose:false}),decipher,createWriteStream(restored,{flags:'wx',mode:0o600}));
    checkDatabase(restored);await install(restored,destination);
    return {format:'SWBK001',authenticated:true,integrity:'ok',bytes:(await lstat(destination)).size};
  } finally {await handle?.close();secret.fill(0);if(temp)await rm(temp,{recursive:true,force:true});}
}

// Operator restore drill only: never start the application against the temporary database.
export async function verifyEncryptedBackup({backupPath,workDirectory,key}) {
  const temp=await mkdtemp(join(resolve(workDirectory),'.switchboard-verify-'));
  try {
    await chmod(temp,0o700);
    const result=await restoreEncryptedBackup({backupPath,databasePath:join(temp,'verified.sqlite'),key});
    return {...result,verified:true};
  } finally {await rm(temp,{recursive:true,force:true});}
}
