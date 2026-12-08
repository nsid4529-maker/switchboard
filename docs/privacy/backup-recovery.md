# Encrypted backups and restore runbook

Implemented locally on 26 November 2026. This is a tested backup tool and operating procedure, **not evidence that hosted backups, off-site storage or production recovery are configured**. It does not encrypt the running SQLite database or its WAL files.

## What the tool does

`src/backup.mjs` uses the Node SQLite [online backup API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html#sqlitebackupsource-dbpath-options), including committed data still in SQLite's write-ahead log. Copying only `switchboard.sqlite` while the server is running is not an equivalent backup.

The snapshot is streamed into an AES-256-GCM envelope with a random 96-bit nonce, authenticated version header and a 128-bit authentication tag. A separate 32-byte backup key is required. Restoring authenticates the complete envelope and runs SQLite `PRAGMA integrity_check` before publishing the restored database. Existing destination files, directories and symlinks are refused; there is no overwrite option. Completed files use mode `0600`, temporary directories `0700`. Publishing uses a same-filesystem exclusive hard link and syncs the file and destination directory.

The envelope covers the **whole database**, including all companies, customer records, transcripts, OAuth credentials, authentication state and any deletion tombstones. This is an operator disaster-recovery tool, not a company-owner download endpoint. Do not offer its outputs to an individual client.

Plaintext temporary files exist inside private temporary directories during creation and restore. Normal completion and errors clean them up. Process termination or power loss can leave temporary files: investigate and remove abandoned `.switchboard-backup-*` / `.switchboard-restore-*` directories on the protected destination volume during recovery. This implementation does not promise secure physical erasure from SSDs, filesystem snapshots or virtual-machine disks.

## Before first production use

The operator must choose and record:

- A protected persistent source volume, including filesystem encryption and who can read the database/WAL. The backup tool does not establish these controls.
- A private staging destination outside the source repository, public web root and synced personal folders. Its parent directory must already exist. Use a local filesystem that supports hard links and directory syncing; upload the completed encrypted archive to the approved backup store afterwards.
- An independent secret-manager entry for `BACKUP_ENCRYPTION_KEY`: exactly 64 hexadecimal characters generated from 32 cryptographically random bytes. Do not reuse the account, connector or calendar encryption key. Keep the key outside the archive and outside version control. Do not paste it into chat or command-line arguments.
- Separate, access-controlled recovery of the application's account, connector and calendar encryption keys. Decrypting a backup alone does not recover encrypted provider tokens if their application keys have been lost.
- An approved off-site store/region, access policy, lifecycle expiry, subprocessors and any international-transfer arrangements. Avoid giving the application write access to the only recovery copy.
- A recovery-point objective (how much newly written work may be lost) and recovery-time objective (how quickly service must return). A nightly backup implies up to approximately one day of data loss; it is not suitable if the agreed objective is shorter.
- An agreed archive retention period with the client and a process for keeping deleted data beyond operational use only until protected backups expire. **No universal retention period is required or automatically applied by this tool.**

A proposed small-pilot operating schedule is nightly encrypted backups, a daily job-success/age check and a monthly restore drill. Adopt or adjust this schedule explicitly; **no scheduler or off-site upload has been configured here**. Alert the operator on failed or missing jobs. Run an additional backup before risky migrations. An encrypted file merely existing is not proof it can be restored.

## Create an archive

Supply `BACKUP_ENCRYPTION_KEY` through the deployment's secret manager/environment. With that environment already loaded:

```sh
node scripts/backup.mjs create /private-data/switchboard.sqlite /private-backups/2026-11-26.swbk
```

These are example paths, not configured locations. The command refuses an existing archive path. Successful output contains only action/format, encryption status and byte count; it never prints key material or customer records. Check its exit status and copy the resulting encrypted archive to the approved off-site store. Record the archive date, size, storage location, responsible operator and result without recording its key.

Do not put secrets literally in shell command text or save them in shell history. On failure the CLI gives a generic message and returns a non-zero exit code; investigate privately with access to the operator environment.

## Restore drill and incident recovery

For a repeatable integrity drill, retrieve an encrypted archive from the approved backup store into an isolated environment, then run:

```sh
node scripts/backup.mjs verify /private-backups/downloaded-archive.swbk /private-recovery-work
```

Supply the key through the existing secret-manager environment; the private work directory must already exist. This command reuses the authenticated restore and SQLite integrity check in a private temporary directory and removes the restored plaintext before reporting success. It prints metadata only and exits nonzero on failure. It never starts the app or contacts providers. Normal errors also clean up; abrupt process termination can leave `.switchboard-verify-*` temporary directories requiring protected cleanup. It does not establish archive freshness, off-site upload, scheduler health, application-key recovery or deletion reconciliation. Record those separately. This is verification tooling, not a configured backup schedule.

1. Work in an isolated recovery environment with outbound provider traffic and incoming calls/webhooks disabled. Do not restore over an active database, attach it to an answering phone line or start the normal app against it yet.
2. Retrieve the archive and the separate backup key through approved operator access. Restore to a new path:

   ```sh
   node scripts/backup.mjs restore /private-backups/2026-11-26.swbk /recovery/switchboard-restored.sqlite
   ```

3. Require successful authentication and `integrity: "ok"`. A wrong key, damaged archive or non-SQLite content must fail without publishing a database.
4. Check expected company/line counts and a synthetic marker or agreed, minimal sample using an authorised operator. Do not dump customers or transcripts into support logs.
5. **Reconcile deletions before use.** An old backup can restore data erased after the archive was taken. Maintain a separately protected deletion/request ledger and apply outstanding deletions and relevant tombstones to the restored copy. The archive's own tombstones cover only deletions known at backup time. There is no automated reconciliation from an external ledger in this release.
6. Reconcile uncertain bookings, CRM writes and SMS outboxes against provider receipts. Do not blindly replay queued/unknown operations; they may already have happened externally. A restored application must remain isolated until its workers cannot cause duplicate communications or actions.
7. Revoke restored company sessions, invitations, pending authentication challenges and identity-approval links; reissue necessary access through a reviewed process. Rotate provider credentials if the incident may have exposed them. This tool preserves data faithfully and **does not automatically perform these incident-specific changes**.
8. Verify the separate application encryption keys and least-privilege access. Test the restored application with synthetic records, including one company-boundary test, before reconnecting providers.
9. Record backup age, restore start/end, integrity result, deletion reconciliation, worker review, authorising operator and any gaps. Only then follow a reviewed cutover procedure and securely retire temporary recovery files.

Do not assume restoration rolls back a Google/Microsoft Calendar, CRM, Retell or Twilio action. Those external systems are separate sources of truth and need their own recovery/deletion coordination.

## Evidence available now

Run:

```sh
node --test tests/backup.test.mjs
```

Synthetic tests demonstrate:

- committed WAL data survives encrypted backup/restore; later writes are excluded from that snapshot;
- archives do not contain the test's plaintext customer string, and archive/restore file permissions are private;
- wrong keys, byte tampering and truncation fail without a restored database, and temporary files are cleaned;
- existing destinations and symlinks are preserved; invalid keys, missing sources and authenticated non-SQLite data fail safely.
- the operator verification command cleans up restored plaintext, reports only metadata, and returns failure without leaking source paths, key material or records.

This evidence covers local functionality. Production filesystem behaviour, off-site access, scheduling, key escrow, lifecycle expiry, current deletion-ledger recovery and live recovery objectives still require a deployment-specific drill.
