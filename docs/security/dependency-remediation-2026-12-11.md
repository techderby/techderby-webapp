# Dependency remediation — 11 December 2026

Status: local changes prepared; full CMS build verification is blocked by the Windows sandbox. Not committed, pushed, deployed, or confirmed closed by Dependabot.

## Evidence and scope

- Repository: https://github.com/techderby/techderby-webapp/security/dependabot
- Checkout: `b47afe3f2ae64b9c17a21779d03d45b916b96639` on `feature/article-editor-enhancements`.
- Browser inspection paginated through all 549 open Dependabot vulnerability alerts. GitHub CLI API access returned HTTP 401; the authenticated browser provided the alert evidence.
- Examples: alerts #223 and #395 (Vitest), #712/#713 (Tinypool), #644/#686/#723 (cross-spawn), #476/#477/#487/#488 (Handlebars), #255/#267/#276 (tar).
- The three starting lockfiles matched the checkout. All three resulting lockfiles are modified local files. npm audit counts packages including affected parents, not GitHub alert records; these counts are not interchangeable.
- Code scanning and malware findings were outside the supplied Dependabot vulnerabilities scope. No alert was dismissed.

## Audit results

| Package tree | Before | After | Critical after | High after | Moderate after |
|---|---:|---:|---:|---:|---:|
| root | 92 | 0 | 0 | 0 | 0 |
| cms | 90 | 31 | 0 | 15 | 16 |
| frontend | 74 | 0 | 0 | 0 | 0 |

## Changes

- Strapi packages upgraded together from 5.50.0 to 5.66.0; sanitize-html upgraded to 2.18.2 through the ^2.18.0 range.
- Docker build/runtime images and CI use Node 22. CMS requires Node >=22.19.0 <23; local validation used Node 22.24.0.
- Frontend uses patched Vite, Vitest, Axios, DOMPurify, Transformers, Zod and refreshed compatible dependencies. Zod type annotations migrated to v4.
- Removed unused frontend react-query dependency; the app uses @tanstack/react-query.
- ESLint upgraded to v9 and its existing TypeScript/recommended rule behavior migrated to flat configuration.
- Removed unused Strapi plugins/provider from the separate root design app. The actual CMS keeps its email provider. Updated root React Router, Vite and Tailwind.
- CMS CI now uses npm ci and retains the reviewed lockfile. Linux SWC and Rollup optional packages are present in the lockfile.
- No blanket force-upgrade or cross-major transitive override was applied.

## Verification

- `npm audit --package-lock-only --json`: root and frontend exit 0; CMS exit 1 with the remaining findings below.
- Frontend `vitest run --maxWorkers=4`: all 84 tests across 23 files passed, including writer role, approval-email and publication-email tests.
- Frontend production build (`tsc -b && vite build`): passed.
- Frontend ESLint: passed after preserving the TypeScript recommended compatibility rules in the flat configuration.
- Root design app production build: passed after the final Tailwind update.
- CMS `strapi build`: TypeScript compilation passed. Admin panel bundling failed to load SWC native bindings because Windows sandbox cache ACLs were rejected. Retrying with a workspace cache did not resolve it. No permissions or native-library security checks were weakened.
- All lockfiles match their manifests and contain no local file dependency links; git diff --check passed.
- Earlier controller-test failures occurred during CMS installation; the complete rerun after installation passed.
- Required next gate: CMS admin build on Node 22 in CI or an unrestricted development terminal, followed by staging checks of sign-in, editorial approval/publishing, uploads, and CMS administration. Production database/runtime and email delivery were not exercised.

## Remaining CMS findings

The latest Strapi release still brings in vulnerable dependency lines. The 31 npm findings are propagated through parent packages; seven packages have direct advisory records. These remain open and are not claimed fixed. Upgrading them across major versions globally can break Strapi and needs a separately validated upstream update or targeted compatibility work.

| Package | Resolved copies | Advisory range |
|---|---|---|
| @hono/node-server | 1.19.19 | 1.19.10 - 2.1.2 |
| css-what | 6.2.2 | 2.0.0 - 8.0.0 |
| glob | 13.0.7, 7.2.3 | <=14.0.5 |
| minimatch | 10.2.6, 11.0.8 | 7.0.0 - 11.0.9 |
| react-router | 6.30.6 | 6.0.0 - 7.18.2 |
| tar | 7.5.22 | <=8.0.1 |
| zod | 3.25.76 | <4.6.6 |

In particular, React Router 6 and Zod 3 are still required by parts of the CMS dependency tree, and the patched tar line is v8. Replacing these blindly would trade a dependency alert for an unverified runtime/API change.

## Lockfile SHA-256

`package-lock.json`
- Before (HEAD Git blob, before checkout line-ending conversion): `5496b62723e2eb3969f2900760d76b7a247bb060b85ca4bbbd9b0f52539363b4`
- After: `83faa99fb7f81631c75cb3fa26c08dc5f0fe9cc4942751f2d65a826e41b2e90d`

`techderby-platform/cms/package-lock.json`
- Before (HEAD Git blob, before checkout line-ending conversion): `63fe4a2c8f5dba100f26459701d58af5ed7e00a898e6efe13949751a459b9f9e`
- After: `723d24217e72c6a249df0128c7d55c502e21d31cf6c3b96513b4a8711eac5d35`

`techderby-platform/frontend/package-lock.json`
- Before (HEAD Git blob, before checkout line-ending conversion): `86d5535fbac807c98ade687a589eff29c4d33cf1132b58f9edadc64f66da13b4`
- After: `720cba95ce9bc35c3f3efb8b72ab6af2eeb6a43d70356283f084d2e2a5ba6737`
