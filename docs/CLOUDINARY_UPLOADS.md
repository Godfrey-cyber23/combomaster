# Cloudinary uploads: setup and handover

## What Cloudinary does

Cloudinary stores files uploaded by staff and members. The backend verifies the
file's extension, declared MIME type, size, and file signature before uploading
it with the official Node SDK. Firestore records each asset's Cloudinary
`public_id`, secure URL, resource type, delivery type, format, dimensions/size,
owner, and lifecycle status. App records link to those tracked asset IDs.

Website content and plan images use normal Cloudinary image delivery. Profile
photos, progress photos, and chat attachments use `authenticated` delivery;
their database records do not make those files public. The API checks the
requesting owner (or administrator role) and redirects to a short-lived
Cloudinary download URL. A temporary signed URL can be shared while valid, so
do not treat it as a long-lived access-control token.

## Create and configure a Cloudinary account

1. Create or select the ComboMaster Cloudinary product environment at
   [Cloudinary Console](https://console.cloudinary.com/).
2. In the product environment's dashboard, copy the **Cloud name** and
   **API Key**. Reveal the **API Secret** only in the trusted hosting secret
   manager or local private `.env`; never paste it into chat, frontend code,
   public settings, screenshots, or logs.
3. Configure these backend environment variables:

   ```text
   CLOUDINARY_CLOUD_NAME=
   CLOUDINARY_API_KEY=
   CLOUDINARY_API_SECRET=
   ```

4. Restart/redeploy the backend after setting the variables. If they are
   absent, upload endpoints return an explicit configuration error rather than
   storing files locally or claiming success.
5. In Cloudinary's product security settings, confirm that authenticated
   delivery is enabled for the account. Keep private assets on authenticated
   delivery; do not make the chat or member-photo folders public.

For local development, copy `.env.example` to `.env` and set credentials
privately. The root `.env` is ignored by Git. Do not put these values in
`frontend/public`, HTML, JavaScript, build-time public variables, or browser
requests.

## Folders and feature mapping

| Cloudinary folder | Feature | Delivery |
| --- | --- | --- |
| `combomaster/content` | Public site CMS images | Public |
| `combomaster/plans` | Admin service and meal-plan images | Public |
| `combomaster/profile-avatars` | Member profile photos | Authenticated |
| `combomaster/progress-photos` | Member progress entries | Authenticated |
| `combomaster/chat` | Client/administrator message attachments | Authenticated |

Cloudinary generates non-user-controlled public IDs. Firestore's
`uploaded_assets` collection tracks the IDs and associates assets with the
relevant content, plan, profile, progress entry, or message attachment. Do not
manually change an asset's public ID or delivery type in the Cloudinary
console; that can break the stored link.

## Limits and supported types

- Website, plan, profile, and progress images: JPEG, PNG, WebP, or GIF, up to
  5 MB.
- Chat attachments: those image types, PDF, plain text, ZIP, MP3, OGG, WebM, or
  MP4, up to 10 MB.
- The backend checks both MIME type and filename extension, then checks the
  file signature/content. Browser validation and previews are convenience
  only; the server remains authoritative.

## Replace, remove, and recover assets

- Replace content or plan images through the relevant editor and save the
  record. The previous asset is removed only after the new asset is linked.
- Members can upload/remove profile photos and add, replace, or remove progress
  photos from Account Settings and Progress Tracking.
- Chat attachments are private and are removable from the unsent preview.
  Clearing a conversation removes its messages and associated attachments.
- The Admin Dashboard's **Website Content & Images** section includes a
  Cloudinary cleanup retry list. Failed deletions and unused staged uploads
  older than 24 hours are retained as
  `cleanup_pending` operations with identifying member/file-name details
  removed. Retry is safe; a still-referenced asset is not deleted.
- Do not delete assets directly from the console unless the related Firestore
  references have first been checked. Use the application editor and cleanup
  retry control so database links and Cloudinary state stay coordinated.
- Existing uploads from before this integration may continue to use local
  `storage/uploads` paths. Those paths are read-only compatibility routes; new
  uploads are not written there.

## Monitoring and troubleshooting

Monitor storage, transformations, and delivery usage in the Cloudinary
dashboard's usage/billing pages. Review account alerts and plan limits before
increasing upload sizes or adding new resource types.

| Symptom | Check |
| --- | --- |
| `Cloudinary uploads are not configured` | Set all three `CLOUDINARY_*` variables on the backend, then restart it. |
| Unsupported format or signature error | Confirm the actual file is intact and its extension/MIME match one of the supported types. |
| Upload failed | Check backend connectivity, Cloudinary account status/usage, folder permissions, and server logs for the request ID. Logs must not contain credentials. |
| Private image or attachment is unavailable | Sign in as the owning member or an administrator and retry through the app; verify the asset's authenticated delivery type and `uploaded_assets` record. |
| Asset deletion failed | Open **Website Content & Images → Cloudinary cleanup retries** in the Admin Dashboard and retry after restoring Cloudinary connectivity/configuration. |
| PDF or archive delivery is blocked | Check Cloudinary product-security settings for raw authenticated delivery; do not work around the setting by making personal attachments public. |

Official references: [Node SDK integration](https://cloudinary.com/documentation/node_integration),
[upload API](https://cloudinary.com/documentation/upload_images), and
[secure delivery](https://cloudinary.com/documentation/control_access_to_media).

## Verification and release checklist

- Configure credentials only in the private backend environment.
- Upload a test image through the CMS or plan editor, save the related record,
  refresh, and confirm the stored image appears.
- Upload an authenticated test attachment as a member and verify it is
  available only while signed in as that member (or an administrator).
- Test invalid signatures, mismatched MIME/extensions, oversized files,
  replacement, removal, and cleanup retry in a non-production environment.
- Verify created folders/assets and usage in the Cloudinary dashboard.
- Remove test assets and their records before promoting the environment.

This workspace has no Cloudinary credentials, so a real upload or dashboard
verification must be completed after credentials are provisioned privately.
