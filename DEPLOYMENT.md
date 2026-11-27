# Elunè — production deployment runbook

Status (2026-11-20): **prepared, NOT deployed.** Every step below changes something outside
this machine (GitHub, Vercel, a hosting provider, a production database), so each needs the
owner's explicit approval.

## Current production (verified)

| Item | Finding |
|---|---|
| Live site | https://elune-gis.vercel.app (Vercel, last built 2026-11-18) |
| Source | GitHub `TiffanyThienny/ELUNE-Library`, branch `main`, commit `8c188fb` (2026-10-28) |
| Build | `vercel.json`: `cd frontend && npm install && npm run build` → `frontend/dist` |
| API base in the live bundle | `http://localhost:5000` = no `VITE_API_URL` set → **browser-only demo mode** |
| Production backend | **None exists** (no hosted API URL anywhere in the code, configs or bundle) |
| Book summary on the live site | `frontend/src/services/mockFallback.ts` of commit `8c188fb` builds a fake summary from title and author ("…reading habits yield profound intellectual compounding") |

`C:\1.PROJECT\ELUNE-Library-main` = that commit (ZIP from 2026-11-10) **plus** all local fixes
(174 changed + 22 new files, nothing missing). It is not a git repository. `C:\1.PROJECT\PAPER`
is a git clone of the same repository at the older commit `4e54162`.

## Target architecture

```
Browser ──HTTPS──> Vercel (frontend/dist, built with VITE_API_URL=https://<api-host>)
                       │
                       └──HTTPS──> Elunè API (backend/Dockerfile) on a container host
                                      ├── PostgreSQL (managed)
                                      ├── persistent volume /data  (PDFs, covers, narration)
                                      ├── Tesseract ind+eng + pdftoppm (OCR, in the image)
                                      └── Gemini API (key only in the host's secrets)
```

Why not Vercel for the API: uploads of up to 50 MB exceed Vercel's request body limit (4.5 MB).
OCR and summaries also run for minutes and need a local disk and Tesseract.

## Steps that need approval

1. **Choose and create the API host** (new service; cost depends on plan). It needs Docker
   support, a persistent volume of about 5 GB or more mounted at `/data`, and HTTPS. Examples:
   Railway, Render (with a paid disk), Fly.io, or any VPS.
2. **Create a managed PostgreSQL database** (new service). Use a NEW empty database; never
   the local `elune_library_main` or PAPER's `elune`.
3. **Set the API secrets on the host** (names: `backend/production.env.example`):
   `DATABASE_URL`, `JWT_SECRET` (new random value), `GEMINI_API_KEY`,
   `GEMINI_MODEL=gemini-3.7-flash`, `FRONTEND_URL=https://elune-gis.vercel.app`,
   `TRUST_PROXY=1`, `UPLOAD_DIR=/data/uploads`.
4. **Apply the schema to the new production database** (migration), from a machine with the
   dev dependencies: `cd backend && DATABASE_URL=<prod> npx prisma migrate deploy`.
   The database is new and empty, so no existing data is touched. Rollback: drop that
   database. Optional seed (`npm run prisma:seed`) **only with `ADMIN_PASSWORD` set** to a
   strong value, because the default `admin123` is public.
5. **Deploy the API** from `backend/` (Dockerfile). Check: `GET https://<api-host>/api/health`
   and `npm run ai:check -- --generate` run on the host (1 Gemini request).
6. **Publish the code to GitHub** (commit and push this folder's changes to
   `TiffanyThienny/ELUNE-Library`), e.g. from a fresh clone with these files copied over.
   `.gitignore` already excludes `backend/.env`, `backend/uploads/*` and `*.local`. A secret
   scan of the publishable files found no real secrets.
7. **Set `VITE_API_URL=https://<api-host>` in Vercel** (Production environment). This is a
   build-time variable, so it holds only the public API URL. Never put the Gemini key there.
8. **Redeploy Vercel** (happens automatically on push to `main`, or with Redeploy in the dashboard).
9. **Verify on https://elune-gis.vercel.app**:
   - the live bundle contains `<api-host>` and no "intellectual compounding";
   - register, upload a PDF, open AI Summary: the panel says "Gemini read the original PDF"
     and "Checked against the book …", and the page citations match the PDF;
   - a book without readable content gives an explicit error;
   - notes, bookmarks and OCR still work.

## Moving existing local books (optional, separate approval)

The production database starts empty. Copying local books (e.g. "Hai" with its OCR) means
copying database rows plus the files in `backend/uploads/` to `/data/uploads`. That is a
production data change and is not part of this runbook.

## Gemini quota

On the free tier each model allows about 20 generate requests per day (on 2026-11-20,
`gemini-3.7-flash` reported the `gemini-3.8-flash` quota, so they appear to share it). A
full-book summary from the PDF costs 1 request (2 if the grounding check asks for a retry).
The text fallback costs about 1 request per 60,000 characters (about 20 for a 633-page book).
Q&A costs 1 per question. A public site will need a paid tier.
