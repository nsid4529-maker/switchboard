// Operator-only CLI. Never expose this as an HTTP endpoint or pass its key on the command line.
import { createEncryptedBackup, restoreEncryptedBackup, verifyEncryptedBackup } from '../src/backup.mjs';
const [action,source,destination,...extra]=process.argv.slice(2);
if(!['create','restore','verify'].includes(action) || !source || !destination || extra.length){
  console.error('Usage: node scripts/backup.mjs create|restore SOURCE NEW_DESTINATION, or verify ARCHIVE PRIVATE_WORK_DIRECTORY. Supply BACKUP_ENCRYPTION_KEY through the secret-manager environment.');process.exitCode=1;
}else{
  try {
    const key=process.env.BACKUP_ENCRYPTION_KEY;delete process.env.BACKUP_ENCRYPTION_KEY;
    const result=action==='create' ? await createEncryptedBackup({databasePath:source,outputPath:destination,key}) : action==='restore' ? await restoreEncryptedBackup({backupPath:source,databasePath:destination,key}) : await verifyEncryptedBackup({backupPath:source,workDirectory:destination,key});
    console.log(JSON.stringify({action,...result}));
  }catch{
    console.error('Backup operation failed. Check the key, input, private destination directory and that the destination does not exist. Existing files were not replaced.');process.exitCode=1;
  }
}
