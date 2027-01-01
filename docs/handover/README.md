# Handover documentation source and maintenance

This folder contains the ComboMaster Fitness User Manual, Project Handover,
and Quick Start in editable Markdown, plus generated PDF and DOCX copies.

## Files

| Document | Editable Markdown | PDF | Editable Word |
| --- | --- | --- | --- |
| User Manual | `USER_MANUAL.md` | `USER_MANUAL.pdf` | `USER_MANUAL.docx` |
| Project Handover | `PROJECT_HANDOVER.md` | `PROJECT_HANDOVER.pdf` | `PROJECT_HANDOVER.docx` |
| Quick Start | `QUICK_START.md` | `QUICK_START.pdf` | `QUICK_START.docx` |

`build_docs.py` creates the PDF and DOCX outputs from the Markdown. Make
changes in Markdown first; avoid editing generated PDF/DOCX copies because
they will be overwritten.

## Build or rebuild

Requires Python 3 and these documentation-only packages:

```bash
python -m pip install --user markdown python-docx reportlab
python docs/handover/build_docs.py
```

Build one document only:

```bash
python docs/handover/build_docs.py --source USER_MANUAL
python docs/handover/build_docs.py --source PROJECT_HANDOVER
python docs/handover/build_docs.py --source QUICK_START
```

The script writes files beside their Markdown sources and does not read
application credentials. Do not add credentials, production screenshots,
customer data, or service-account files to these documents.

## Review checklist before publishing

1. Recheck each user-facing workflow against the current frontend and backend.
2. Verify plan prices, renewal/cancellation behavior, supported upload limits,
   contact details, deployment topology, and retention claims with the service
   owner.
3. Keep unverified or unavailable integrations explicitly labeled as such.
4. Review privacy, terms, and retention with qualified counsel; the project
   source itself calls for legal review.
5. Capture real screenshots from a staging account only after testing. Hide
   personal data, order references, private URLs, browser tokens, and admin
   credentials. No authentic screenshots were available for the current
   edition, so none have been fabricated.
6. Rebuild PDF/DOCX and verify that links, tables, page breaks, and file
   contents are readable.
7. Store only approved documents in public downloads; keep technical and
   operational handover details restricted to authorized maintainers.

## Known scope of this edition

This documentation is based on the checked-in repository and previously
recorded focused implementation tests. It is not a live-service certification.
Hosting account ownership, production secrets, provider dashboards, backups,
domain ownership, live email/SMS delivery, real payment transactions, and
Cloudinary dashboard assets were not available for verification. The Project
Handover records these limitations and the known plan, campaign, CI, and
backup gaps.
