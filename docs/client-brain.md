# Client brains

Each client line has a durable knowledge store in Switchboard's private SQLite database. The operator can keep business facts, policies, procedures, preferences and decisions, with a source and an edit history. The existing line settings remain the business identity, conversation style and action permissions.

## Using it

1. Select the client's line and open **Client brain**. Save unfinished agent settings first.
2. Add a note with a title, category, answer and source. Paste plain text or Markdown; sources are labels, not automatically downloaded documents.
3. Choose **Team only** for internal information. For information the receptionist may use, choose the caller audience and explicitly approve the note after checking its accuracy and removing customer details or secrets.
4. Test the saved draft. Then activate the saved revision to change the telephone agent. Notes saved or approved in the workspace do not change the active version.

The agent uses approved caller notes to answer business questions and understand procedures. Its calendar tools still determine actual availability and booking outcomes. A document cannot enable a disabled tool, change an approved job's price, or bypass caller agreement.

## Learning from conversations

Signed post-call analysis can suggest a generic question the agent could not answer or a claimed policy correction. These appear in the private **Review inbox** as unverified observations. The server accepts these only for analysed inbound telephone calls associated with the correct saved agent profile. Browser tests do not create observations.

Review an observation, check it against the business's actual policy, and rewrite it as a useful note. Saving the reviewed note resolves the observation atomically. It can stay a draft or be approved; it becomes live only after activation. Dismiss irrelevant suggestions. Duplicate provider events cannot reopen a reviewed item or create extra notes. An AI suggestion is never automatically treated as a company fact.

The extraction prompt asks for generic questions without personal data. This is a model instruction, not guaranteed redaction: the inbox remains private, and an operator must remove personal details before approving a caller-facing answer. Existing call records are available separately to the authorised operator. This brain is business memory, not a shared customer dossier.

## Versions, search and privacy

- A note has its own revision and source. History preserves previous contents and identifies changes as made by the workspace operator. Company owner logins are now separate, but note history still uses the legacy workspace-operator label; it does not provide named-employee audit attribution.
- Every note change increments the saved line and brain revisions. Preparation takes a fixed snapshot of approved caller notes and creates a separate Retell knowledge base. The saved profile retains that snapshot. Existing agents keep their original knowledge; restoring a previous live agent also restores its original brain snapshot.
- Team-only notes, draft or archived notes, source labels, observation contents and review identifiers are excluded from the provider upload. Approved titles and answers, plus entry/version identifiers, are sent to Retell for retrieval. They are bundled into one text source to stay within the provider’s [text-source quotas](https://docs.retellai.com/build/knowledge-base). Legacy approved FAQs and public website sources continue to work alongside them.
- The workspace's note search is local keyword matching. Voice retrieval uses the existing Retell knowledge base. This does not install FastEmbed or reproduce the upstream hybrid-search algorithm.
- Notes, history and observations are scoped by server-controlled line IDs. Company owner sessions can access only their own lines; the operator can access all lines. Different lines belonging to the same client do not yet share a brain. Do not give customers the operator password.
- Export downloads a private Markdown copy of all notes, including team-only, draft and archived notes, with source labels. It excludes call observations and the full edit history. Runtime brain data never belongs in the source ZIP, Graphify graph or a public GitHub repository.

## Limits and acceptance

The pilot supports 200 notes per line including archives, 6,000 characters per note, and 64,000 characters of approved caller answers. The UI shows the newest 100 pending observations and the newest 50 versions of a note. History remains in SQLite. There is no automated retention/deletion process for this new memory; archiving removes a note from future preparations, not from older agent snapshots or provider knowledge bases.

The database remains on Switchboard's persistent server volume. Voice, AI analysis and approved knowledge retrieval use Retell in the cloud. The client does not need a computer running. There is no autonomous self-modification of agent rules, scheduler, arbitrary shell execution, file crawling, CRM synchronisation or cross-call caller identification in this feature.

Automated tests cover scoped reads/writes, stale edits, rollback, persistence, approval boundaries, provider uploads, signed observations and duplicate delivery. The demo was also checked against the real Retell playground: an approved answer was retrieved, an unknown price was deferred, private-note disclosure was refused and a caller claim did not authorise a booking. These four synthetic text cases do not measure speech or general reliability. A real telephone conversation is still required to assess retrieved-answer accuracy and audible latency. Test an approved answer, an unknown question, a conflicting source, a false caller claim and a second client with different facts. Verify the unknown question reaches the review inbox, approve a checked answer, then activate and call again.

## Upstream ideas and provenance

Reviewed 24 November 2026:

| Source | Useful pattern | Switchboard implementation |
| --- | --- | --- |
| [second-brain-starter at 74f7544](https://github.com/coleam00/second-brain-starter/tree/74f7544ff064310994f3aa91f75664ce9b970d4e) | Separate identity/profile, curated lasting memory and daily observations; retrieve relevant information instead of placing everything in a prompt. | Existing business profile plus categorised, sourced notes; approved note retrieval; private observations reviewed into lasting knowledge. |
| [brain-agent-template at c971202](https://github.com/ArcInstitute/brain-agent-template/tree/c971202beeec6b500facaf645f485264ce2b9a96) | Per-owner state, observations versus learnings, owner inbox and a change log. | Server-enforced line scope, review inbox, revision history and fixed agent snapshots. |

Both inspected repositories provide templates and architectural guidance; neither is a drop-in multitenant telephone backend. Neither inspected tree exposed a licence file or declared a recognised repository licence. Switchboard uses an original implementation of the ideas, with no upstream code copied or installed. Public-GitHub memory storage, self-edited prompts, global hooks and unrestricted autonomous actions were not imported.
