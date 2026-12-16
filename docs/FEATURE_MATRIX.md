# Feature/API matrix

Source defaults: all features enabled, none premium, maintenance/banner off. Monthly NGN 1,500 / 30 days inactive; annual NGN 4,000 / 365 days active. See feature-defaults.json for complete labels/defaults. Live settings require an authenticated admin check after deployment.

| Key | API prefixes |
| --- | --- |
| courses | /courses, /me/courses, /catalog/courses, /enrollments |
| programme | /department, /feed |
| groups | /groups |
| materials | /material-saves, /my-materials |
| materialUploads | Contextual / frontend only; see notes below |
| materialSharing | Contextual / frontend only; see notes below |
| readingHub | /documents |
| reference | Contextual / frontend only; see notes below |
| timetable | /timetable, /class-events |
| courseRep | /users/course-rep-status |
| practice | /quizzes, /questions |
| utme | /utme, /practice |
| aspirantHouse | /houses |
| choices | /aspirant/me |
| news | /news |
| vault | /vault |
| upgrade | /subscriptions, /billing |
| results | /me/results |
| downloads | Contextual / frontend only; see notes below |
| tests | /tests |
| search | /search |
| secretariat | /secretariat |

## Contextual and shared paths

- materialUploads: enforced by personalUploadAccess during document creation; generic storage presigning also serves avatars, news and group files and has no feature-wide gate.
- materialSharing: send checks off/limited and premium in its controller; receiving existing shares stays free.
- reference, downloads: frontend/static surfaces; source absent, no exclusive API routes.
- courseRep: status endpoint gated; shared timetable/feed management still follows timetable/programme plus role/capability checks. A dedicated panel-only flag cannot disable unrelated shared APIs.
- All /admin, /users, /org, /files, moderation, support, auth, security, settings, notifications, institutions and academics routes use their own authentication/capabilities rather than student feature switches. Staff bypass feature gates.
- /billing and checkout/verify remain outside premiumGate so free users can upgrade; upgrade feature gates subscriptions and new checkouts, not verify/webhook payment completion. Webhooks stay public and signature checked.
- Search respects the search switch plus category availability and paid access, retaining empty arrays for blocked categories.
- Documents share a Reading Hub path even for personal-library writes. Turning readingHub off also blocks those routes; splitting frontend/API contracts needs original UI source.
- SSE stream is shared transport; all writes and group-member targeting still enforce access.
