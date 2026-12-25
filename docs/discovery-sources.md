# Discovery sources

`scripts/job-pilot.mjs` reads public APIs, feeds and pages only: no login, no paid API, no browser disguise. `robots.txt` is checked
before every request (fail-closed) except for the two original APIs (Bundesagentur, Arbeitnow). A refusal is never worked around.
Checked on 2026-12-19; check a site's `robots.txt` **and** terms again before adding it.

## In use

| Source | Access | Text |
|---|---|---|
| Bundesagentur für Arbeit | public API | full |
| Arbeitnow | public feed | full |
| greenjobs.de | Atom feed | JSON-LD page |
| goodjobs.eu | jobs sitemap | JSON-LD page, states the employer's website |
| OMR Jobs | list page (newest only) | JSON-LD page |
| Berlin Startup Jobs | RSS (engineering, marketing; 12 newest each) | JSON-LD page |
| Personio, JOIN, Recruitee, Teamtailor, Greenhouse, Workable, Lever | employer boards from the career-ops registry, German employers only | vendor API or JSON-LD page |

Softgarden, Onlyfy, B-ITE, d.vinci, Workday and others have no list of German boards in the registry. Vacancies there are still read when a
posting or the employer's site links to them (`crawl.ats_hosts` in `config/verification/rules.json`).

## Not used

| Site | Reason |
|---|---|
| Stellenanzeigen.de, Yourfirm, Jobbörse-direkt, StepStone, Monster, Jobvector, IT-Jobs, Joblift, Jobrapido, Absolventa | refuse automated access (HTTP 403/405 on robots.txt) |
| t3n Jobs, Heise Jobs | robots.txt answers 503 |
| Jobware | robots.txt allows, but its sitemap answers 403 |
| LinkedIn | robots.txt disallows everything |
| XING | robots.txt disallows the job search |
| ZEIT Jobs, dasauge, get-in-IT | terms forbid bots or automated queries |
| Empfehlungsbund | robots.txt disallows the search pages its adapter reads |
| SmartRecruiters, Ashby | API hosts refuse robots |
| Jobs.meinestadt.de | terms could not be read, so not enabled |
| Indeed | robots.txt blocks feeds and many search URLs; no free API for job seekers |
| GermanTechJobs | feed is gone (redirects to another product) |
| Online-marketing-jobs.de | host does not exist |
| StudentJob | mostly student side jobs, which the profiles exclude |
| Adzuna | website refuses robots; an official API exists but needs a registered key |

## How a run works

1. Sources run in parallel and fail independently (`sources.<name>.error` in the output). Employer boards with one host name per company
   run last and with little parallelism, because a home router answers DNS slowly.
2. Employer boards rotate: `PILOT_ATS_MINUTES` (8) per run, the next run continues where the last one stopped. Relevant jobs of boards not read
   today stay for 14 days while their page is still open; an unreachable page is left out that day and tried again,
   a page that is gone (HTTP 404/410) is dropped. Applications with documents
   but no Gmail draft yet also stay (up to 30 days, until the posting closes), so a list that misses them does not revoke their approval.
3. `local-files/jobs/discovery-cache.json` keeps pages for 7 days. Deleting it only costs time.
4. Duplicates are merged across sources before matching; the kept job keeps the other posting's employer links and application address. A
   further job at a company that already has a Gmail draft, or the same text in another city, is flagged as a possible duplicate: a human decides.
5. Order: junior titles, postings with an application address, relevance; postings that demand 3+ years go last. `PILOT_LIMIT` (150) is a ceiling.

Matching reuses Ollama answers for identical requests for 30 days (`ollama-proxy`, `~/.cache/ollama-proxy`), so only new postings cost time.
