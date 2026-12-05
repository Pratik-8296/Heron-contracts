# Practical: Heron Contracts

## Background

Heron Contracts is a B2B product that companies use to keep track of the contracts they hold with suppliers, landlords and partners. Contract owners upload contracts as PDFs, the system reads the key terms, approval rules that each company sets up decide who in legal must approve each contract, and the system makes sure nobody misses the date by which a contract has to be renewed or ended. Partner systems, such as procurement and e-signing tools, connect through a public API and webhooks.

Many companies share one deployment, and each company is an **organisation** in the system. Organisations will use this with real commercial and personal data.

This practical is larger than a typical take-home. Plan your time, and tell us in your Notes what you prioritised and what you left out.

## Users

Every user belongs to one organisation and has one role:
- **Contract owner**: uploads contracts, checks and corrects what was read from them, manages counterparties, submits contracts for legal review, and decides whether their contracts are renewed or ended. Owners see only the contracts they own.
- **Legal reviewer**: approves, rejects or sends back for negotiation the contracts waiting for their approval. Reviewers see the contracts waiting for them and the ones they have already decided.
- **Admin**: everything a Contract owner can do, for every contract in the organisation, plus the organisation's settings, users, approval rules, API keys and webhooks. Admins record when a contract has been signed and can also approve contracts when a rule asks for an Admin.

## What to build

1. **Sign-in.** Users sign in with email and password. Each user has a timezone.

2. **Counterparties.** Owners and Admins keep a list of counterparties (the other party to a contract), each with a name, the name of the person who signs for them, and that signatory's government ID number, which some contracts require to be checked before signing. Owners can enter or change the ID number but can't see it once saved. Only Admins can view it, when they record a signing.

3. **Contracts.** An owner uploads a contract (PDF only, up to 10 MB), which creates a contract in the Draft state, owned by them. Files are stored in S3-compatible object storage.

4. **Contract reading.** Contracts are text-based PDFs, such as the ones produced by word processors and contract tools. After upload, each contract is read automatically: extract its text and find the counterparty, contract title, contract value, start date, end date or term in months, notice period in months, whether it renews automatically, and the renewal term in months. Suggest a category: Software, Professional services, Lease, Supply, Confidentiality or Other. Each value gets a confidence score from 0 to 1 showing how sure your extraction is of it. Users can see the processing status of each contract and correct the values, and the owner links the contract to a counterparty from the list.

   Contracts don't share one layout, but the key terms often appear on the first page like this:
   ```
   SERVICES AGREEMENT
   Contract title: Data platform support
   Counterparty: Copperleaf Analytics Pty Ltd
   Contract value: 84,000.00
   Start date: 2026-09-01
   End date: 2027-08-31
   Notice period: 3 months
   Automatic renewal: Yes, for 12 months
   ```
   Expect variation: other labels such as "Supplier", "Commencement date" or "Total fees"; dates written like "1 Sep 2026"; a term in months ("Term: 24 months") instead of an end date; notice and renewal terms written as sentences ("Either party may end this agreement by giving 6 months' notice"); and values that are missing altogether. You don't need to handle every layout in the world. Tell us in your Notes what yours copes with.

   Extraction must run locally inside your Docker Compose setup, with no external services or API keys. Scanned documents and photos are out of scope, so you don't need OCR.

5. **Workflow.** A contract moves through these states:
   - **Draft**: uploaded; the owner checks the values and submits it for legal review.
   - **In legal review**: waiting for the approvals the rules require (see 6).
   - **Negotiation**: a reviewer wants changes, with a comment. The owner uploads a revised version and submits it again, and the rules are checked again.
   - **Rejected**: with a reason. This is final.
   - **Ready to sign**: every required approval has been given, by different people.
   - **Active**: an Admin, or a partner system through the API, has recorded that the contract was signed, with the signing date.
   - **Notice given**: the owner or an Admin has given notice to end the contract. It stays in force until its end date.
   - **Ended**: the end date has passed without a renewal. This is final.

   Nobody can approve a contract they submitted for review. Admins can reassign a contract's pending approvals to a different reviewer, for example when someone is on holiday.

6. **Approval rules.** Admins set up their organisation's approval rules in the app, without code changes. Each rule has:
   - **Conditions** on the contract's value, category, term in months, whether it renews automatically, or counterparty. The operators are equals, does not equal, greater than, less than and is one of. A rule's conditions are combined with either AND or OR.
   - **One outcome**: either *require N approvals* (1 to 3) from a group (all Legal reviewers, all Admins, or named users), with a priority of Low, Normal, High or Urgent; or *reject automatically* with a reason.

   Rules are checked when a contract is submitted for review, in the order the Admin puts them in, and the first rule that matches decides. If none match, the contract needs one approval from any Legal reviewer, at Normal priority. Admins can add, edit, reorder, turn off and delete rules. Each contract shows which rule decided its approvals.

7. **Contract dates.** Each organisation works in one currency, so values have no currency. All contract dates are calendar dates, not moments in time.
   - **Adding or subtracting months** keeps the day of the month. If that day doesn't exist in the resulting month, use the last day of that month: 31 August minus 6 months is 28 February (29 February in a leap year).
   - If a contract gives a **term** instead of an end date, the end date is the start date plus the term, minus one day: a 24-month term starting 2026-09-01 ends on 2028-08-31.
   - The **term in months** used by rules is the number of whole months from the start date to the day after the end date.

8. **Renewal and notice.** Each contract has a notice period in months; a contract with none uses the organisation's default notice period.
   - The **notice deadline** is the end date minus the notice period.
   - Notice to end the contract can be given only on or before the notice deadline, judged by the date in the organisation's timezone at the moment notice is given.
   - An Active contract that **renews automatically** and has no notice by its deadline renews the day after the deadline: its end date moves forward by the renewal term, and it gets a new notice deadline.
   - A contract that does **not** renew automatically can be renewed by its owner or an Admin any time before its end date, which moves the end date forward by the renewal term.
   - A contract whose end date has passed without a renewal becomes **Ended**.
   - These date changes happen in a daily background check. Provide a way to run that check manually for testing, for a date of the tester's choosing.

9. **Contract list.** Users can filter contracts by state, owner, reviewer, counterparty and notice deadline range, sort them, and page through them. Contracts whose notice deadline is within 30 days are marked. Each contract has a detail view with its values, document versions, approvals, renewals and history.

10. **Live updates.** When a contract changes, everyone looking at the list or at that contract sees the change without reloading. The detail page shows who else is viewing the contract right now. If a user saves changes to a contract that someone else has changed since they opened it, don't overwrite the other person's changes: tell the user and let them reload.

11. **Public API.** Admins create API keys for partner systems, choosing read-only or read-write access, and can revoke them. With a key, a partner can:
    - list contracts (filtered by state and by "changed since") and get one contract;
    - create a contract by uploading a PDF, with an optional external reference;
    - record that a Ready to sign contract has been signed, with the signing date.

    Lists use cursor-based pagination. Each key is limited to a request rate you choose and document; past it, the API answers 429. Publish an OpenAPI description of the API.

12. **Webhooks.** Admins can register URLs to be notified of the events `contract.status_changed`, `contract.signed` and `contract.renewed`, for example to update a procurement system.

13. **Email notifications.**
    - Reviewers are emailed when a contract needs their approval.
    - The owner is emailed when their contract is sent back for negotiation or rejected.
    - The owner and all Admins are emailed once when a contract's notice deadline is 30 days away.

14. **Reports.** For Admins:
    - upcoming notice deadlines: the number and total value of Active contracts whose notice deadline falls in each of the next 12 months;
    - total value of Active contracts by category;
    - average days from first submission to Ready to sign.

    Reports can be filtered by date range. Any filtered contract list can be exported to CSV; organisations can have hundreds of thousands of contracts, so the export may take a while, and the user downloads the file when it is ready.

15. **Audit history.** Admins can see who changed what, and when: on each contract, on approval rules, on API keys and on signatory ID numbers. Changes made through the public API show which key made them, and changes made by the daily check say so.

16. **Organisation settings.** Timezone and default notice period in months.

## If you have time

These are optional. Pick any, or something else you think matters:
- previewing which existing contracts a draft rule would match before saving it;
- a webhook delivery log, with a way to send a delivery again;
- an admin view of processing failures;
- a metrics endpoint;
- comments on contracts with @mentions.

## What we provide

This brief and a `samples/` folder with three example contracts as text-based PDFs. They are a starting point, not a test set: make more of your own to cover the variations described above. A word processor or a browser's print-to-PDF will produce text-based PDFs.

## Technical requirements

- The backend uses Node.js, TypeScript, Express and MySQL 8. The frontend uses React and TypeScript. Use any other libraries you like, and add Redis if you need it.
- Everything runs with Docker Compose. That includes the API, the frontend, MySQL, S3-compatible storage (MinIO or LocalStack), a local SMTP catcher such as Mailpit, and anything else you add.
- In production we run several copies of the API behind a load balancer, plus one or more background workers. Your Compose setup must do the same: **at least two API containers behind one entry point** (for example nginx), so we can test the app that way.
- The load balancer needs a liveness endpoint and a readiness endpoint.
- Write the code so it could run on AWS in production: use the AWS SDK for storage, and keep all configuration in environment variables.
- Provide a seed command that creates **two organisations, each with at least one user of every role**, plus counterparties, a few approval rules and enough contracts in different states, with a range of end dates, to make the app meaningful to explore.
- Provide a second command that loads **200,000 contracts** into the first organisation, so we can try the app at a realistic size. It should finish in under 10 minutes.

## How we will run it

We will run **exactly the commands in your README**, in order, on a clean Ubuntu 24.04 (x86_64) machine that has only Docker Engine 27 and Docker Compose v2 installed. Nothing else is installed: no Node and no make.

If the application does not start this way, the submission is not evaluated. Please test it from a fresh clone before you submit.

## What to submit

Submit a GitHub repository and give us access by the deadline in your invitation. The README must include:
- the setup, seed and large-data commands;
- the demo login for each seeded user, and how to get an API key for each organisation;
- how to run the daily check manually for a chosen date;
- where to find the OpenAPI description;
- how to run your tests;
- a **Notes** section, where you can tell us anything you want about your work.

## AI tools

Use any AI tools you like; we expect you to. If you want, you can include your AI session transcripts or prompts in the repo.
