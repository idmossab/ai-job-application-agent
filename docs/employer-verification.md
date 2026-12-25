# Employer verification (Step 10G)

`scripts/employer-verification.mjs` checks a discovered job on the employer's own site and records how to apply.
It is deterministic: no AI and no paid APIs. It is read-only towards jobs, approvals, n8n, Sheets and Gmail.

```bash
node scripts/employer-verification.mjs verify                       # all jobs in local-files/jobs/pilot-jobs-v2.json
node scripts/employer-verification.mjs verify --only APP-XXXXXXXXXX # one job; merged into the existing result file
node scripts/employer-verification.test.mjs                         # offline, fictional fixtures
```

Output: `local-files/jobs/employer-verification.json` (mode 600). It is the only file written.

## Pipeline

1. **Seeds.** Employer links only. Aggregator hosts are dropped (`crawl.aggregator_hosts`).
   - Optional `local-files/jobs/employer-links.json` (`{ "APP-..": ["https://.."] }`), maintained by a human.
   - Links in the job description.
   - The BA `allianzpartnerUrl` (`external: …`).
   - URLs in the history row.
   - The domain of an unverified history email. This is a site hint only; the vacancy must still match on that site.
2. **Crawl.** Same site, known ATS hosts, or independent recruitment domains: a host that names the company and contains `jobs`, `karriere`, `bewerbung` and similar, e.g. `company-jobs.de` or `bewerbung.company-gruppe.com`. At most `max_pages_per_job` pages.
   - **Sitemaps:** each seed origin's public sitemaps (from robots.txt, else `/sitemap.xml`; at most 4) are read first. Vacancy URLs whose slug matches the title jump the queue.
   - **JavaScript pages:** pages that load scripts are rendered once in headless Chrome (career-ops Playwright, honest user agent) when they have almost no server text, or when a career or job-list page contains no title-matching link. At most 3 renders per job.
   - **Card layouts:** links without text take the text parts of their card.

   Links are visited in this order:
   1. title-matching links, including title/URL pairs from embedded Next.js/Nuxt JSON;
   2. job-list links;
   3. career links.
   Further seeds: the posting itself when it is on an employer ATS, the employer website a job board states, links of merged duplicate
   postings, and the domain of an e-mail address in the posting (a hint only: such a domain does not prove an address unless it names the company).
3. **Fallback.** If the seeds give no vacancy, `confirmAtEmployer` from career-ops runs. It probes public ATS board APIs through the same robots.txt and pacing gate as every other request.
4. **Match.** A page counts as the vacancy at one of two levels:
   - `VERIFIED`: title similarity ≥ 0.85, the company name is on the page or its host, and ≥ 60 % of the posting's description words are on the page.
   - `PROBABLE`: the same title and company checks, plus either ≥ 30 % of the description words or the city on the page. A human must confirm a `PROBABLE` page, and it never enters a queue.
   - Title parts around `:`, ` - ` and `|` are also compared.
5. **Extract** from the vacancy page, plus up to 2 linked "Bewerbungsprozess" pages on the same site (`scope: site`):
   - **Emails.** Only addresses literally in the page text or a `mailto:` link. `[at]` and `(dot)` obfuscation is normalized.
     Each address is classified by its own clause as one of APPLICATION, ENQUIRY, PRIVACY, REFUSED or OTHER.
     Data inside scripts (embedded JSON) is never read for emails.
   - **Portals.** Apply links, in-page apply buttons, forms on ATS hosts, and written instructions ("über unser Online-Bewerbungsformular").
   - **Attachments.** Requested documents, certificate types, PDF grouping rules (separate cover letter, combined CV and supporting documents, single PDF, maximum size, maximum file count) and the exact instruction sentences.
     Privacy and cookie text is ignored.
6. **Route.** EMAIL, PORTAL, BOTH or UNKNOWN. German and English instruction phrases are both recognized.
   - **Conflicts:** any refusal of email applications (on the page or in the posting text) combined with an offered address, or more than one application address, goes into `conflicts`. Such a job gets `preferred_channel: null` and `queue: review`: email is never chosen automatically.
   - `preferred_channel` is EMAIL whenever an application address is verified (email-first), but a human still approves before anything is sent.
   - Statements that refuse email applications are stored as evidence: `email_refused_text` comes from the vacancy page, `posting_email_refused_text` from the posting text.

## Record fields

- `status`: VERIFIED, PROBABLE, NOT_FOUND, BLOCKED (robots.txt or 401/403/429) or UNREACHABLE.
- `vacancy`: `{url, fetched_at, page_sha256, match}`.
- `application_emails[].evidence[].text`: exact supporting sentences, capped at 600 characters.
- `fetch_log`: every request, with its time and outcome.
- `channel_guard`: history status, `already_applied` and `documents_prepared`. Already-applied jobs never enter a queue, so nothing is applied to twice through different channels.
- `suggested_record_update`: a suggestion only. Approved records are never changed automatically.

`summary.per_source` holds the email discovery rate by job source and by discovery path. `email_queue` and `portal_queue` hold verified jobs only, ranked by the existing relevance score. Matching standards are unchanged.

## Safety

- **robots.txt:** checked through career-ops `robotsAllows` and fail-closed: a robots.txt that can't be read or parsed means no fetch.
- **Rate limiting:** at least 2 s per host, or the site's Crawl-delay if longer (capped at 30 s). A host is skipped after a refusal.
- **Transport:** career-ops `_http.mjs`, which provides the IP guard and the body cap. Redirects are followed manually, at most 3 hops, and never to aggregators.
- **Untrusted content:** page text is matched against fixed rules and stored as capped evidence. It is never executed and never followed as an instruction.
- **Profiles:** nothing is specific to one profile. Rules live in `config/verification/rules.json`.

## Known limits

- **CAPTCHAs and anti-bot pages:** never solved or bypassed. The host is treated as access-restricted.
- **Company-named sites:** without any other link, `www.<company name>.de/.com` is tried. The page must name the company and the vacancy
  must still match. E-mail addresses are never guessed. Nothing is tried after a refusal.
- **ATS application forms:** these often carry no description text, so the match stays PROBABLE.
- **Site key:** the two-label site key is wrong for `*.co.uk`-style domains.

## Recruitment platforms and cache

- An application address on a VERIFIED vacancy page hosted on a known platform (`crawl.ats_hosts`, e.g. Personio) is usable
  (`trusted_platform: true`) only when the page names the employer, states the address explicitly for applications, and the
  address's own domain is made of the employer's name. Platform, third-party and free-mail addresses never qualify.
- A cached record is reused only while application id, job id, company and title are unchanged (and younger than 3 days).

## Manual e-mail verification

Every live `Review Queue` job with a score of 75 or more is listed in the Google Sheets tab `Email Verification` (Workflow 16), also when matching
says MANUAL REVIEW. Stale, submitted, skipped and blocked jobs stay out. Yellow rows wait for your e-mail check, green rows are sent (`Sent Date` filled). Sent applications are also green in `Review Queue`.

1. Open the job or the employer page in your own browser. Solve a CAPTCHA there yourself; the agent never does.
2. Enter `Manual Email` (exactly as published), `Evidence URL` (the page that shows it) and, if useful, `Application Instructions`.
3. Choose `Confirmed - email application allowed`. **This is also your approval of the job** (Workflow 10 writes
   `Approve` and the acknowledgement into `Review Queue`), so read the posting first. Without this choice nothing is used. `Skip` stops the job, also
   when its address was verified automatically; `No email application` ends it here.

The next hourly tick (08:15-20:15) saves the confirmation in `local-files/jobs/manual-verification.json`. Workflow 09 then uses it as the verified
e-mail route of that vacancy, and WF10-WF15 run as usual: score, duplicates, daily limit, documents, Gmail **draft**. `Status` shows the progress.
The confirmation also stands in for the final document approval (Workflow 14 writes `policy-approval.json`, policy `email-confirmation/v1`,
while the auto-policy switch is on): no `Document Review` Approve is needed. A decision you set in `Document Review` still wins.

- Your cells are never changed after the row was created. `Application ID`, `Company`, `Job Title`, `Score`, `Job URL`, `Status`, `Added Date` (day the row was added) and `Sent Date` (`Applied Date` from Applications) belong to the agent.
- An address typed into `Review Queue` does not count; it is copied once to `Manual Email` as unconfirmed.
- One confirmation approves the job once. If the job changes later, `Status` asks you to confirm again.
- A changed address or evidence is a new confirmation. Confirmations expire after 14 days, like automatic ones.
- Still blocked: an employer page that refuses e-mail applications, a different automatically verified address, a submitted application, a duplicate.
- `Application Instructions` are for your check of the draft; the agent does not act on them.
- Open jobs stay in the discovery dataset for up to 30 days, until the posting is closed.
