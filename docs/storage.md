# File Storage

Uploads (avatars and any file sent through the storage plugin) go to the provider named by
`STORAGE_PROVIDER` on the API service. The providers live in
`libs/api/integrations/src/lib/storage/providers/`. The API refuses to start when the chosen
provider's required variables are missing. Outside local development the pre-deploy check
(`pnpm prisma:deploy`) refuses it too, so such a deploy stops before its migrations.

| `STORAGE_PROVIDER` | Required                                                                               | Optional                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `local` (default)  | none                                                                                   | `LOCAL_STORAGE_PATH` (default `./uploads`), `STORAGE_ALLOW_LOCAL`                                                       |
| `s3`               | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`                          | `AWS_S3_REGION` (default `us-east-1`), `AWS_S3_ENDPOINT`, `AWS_S3_FORCE_PATH_STYLE`, `AWS_S3_CDN_URL`, `AWS_S3_PRIVATE` |
| `gcs`              | `GCS_PROJECT_ID`, `GCS_BUCKET`, and `GCS_KEY_FILE` or `GOOGLE_APPLICATION_CREDENTIALS` | `GCS_CDN_URL`                                                                                                           |
| `cloudinary`       | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`                 | none                                                                                                                    |
| `imagekit`         | `IMAGEKIT_PUBLIC_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT`                 | none                                                                                                                    |

Outside local development the API also refuses to start on `local`; see
["`local` is for development only"](#local-is-for-development-only). An unknown provider name stops
it everywhere.

`.env.example` sets `STORAGE_PROVIDER=local` and lists the other variables, commented out.

## What an upload may be, and where it lands

These rules hold for every provider. They are enforced in `StorageService`
(`libs/api/custom/src/lib/plugins/storage/storage.service.ts`), before a provider is called.

**Type.** A file's type is decided from its content (its leading bytes), never from the file name
or the MIME type the client declares. The stored extension and MIME type come from the detected
type. A file whose content is not on the allowlist is refused with a 400.

- Avatars and organization logos: PNG, JPEG, GIF, WebP or AVIF, always.
- The `uploadFile` mutation: the types in `STORAGE_ALLOWED_UPLOAD_TYPES`, a comma-separated list
  of `png`, `jpeg`, `gif`, `webp`, `avif`, `pdf`, `zip`, `docx`, `xlsx`, `pptx`, `mp3`, `wav`,
  `mp4`, `txt`, `csv`, `json`. Unset means images only (`png,jpeg,gif,webp,avif`). The API
  refuses to start on a name that is not in that list.
- `docx`, `xlsx` and `pptx` are told apart from a plain `zip` by the entry names in the archive's
  central directory. No entry is decompressed, so this identifies the container, not what is
  inside it. The scan is bounded: an Office file that is zip64, or whose marker entries come
  after the first 2000 entries, is treated as `zip`.
- `txt` means any valid UTF-8 text in a file named `.txt`, and `csv` and `json` likewise for
  their extensions (`json` must also parse). Text has no signature, so allowing `txt` allows
  markup saved as `.txt` too; it is stored and served as `text/plain`, never as HTML.
- SVG, HTML and XML are not types the plugin knows, so they cannot be allowed. To accept another
  type, add its signature to `libs/api/integrations/src/lib/storage/file-types.ts`.
- Server-side code that calls `StorageService.uploadFile` directly can pass its own
  `allowedTypes` for that call.

**Location.** The client never chooses where a file lands.

- A folder is a relative path of segments separated by `/`. Each segment is 1 to 64 letters,
  digits, underscores or hyphens. Anything else (`..`, a leading or trailing slash, a backslash,
  a dot, a space) is refused with a 400.
- `uploadFile(file, folder)` stores under `user_files/<the caller's user id>`. The optional
  `folder` argument only names a sub-folder below that: at most four segments and 128 characters
  in all.
- Server-side callers of `StorageService.uploadFile` pass a folder built from server-side values:
  at most eight segments and 255 characters in all.
- User and organization ids are folder segments (`user_files/<id>`, `user_avatars/<id>`,
  `org_avatars/<id>`), so an id must itself be 1 to 64 letters, digits, underscores or hyphens.
  The template's ids are UUIDs, which are. An app that changes its id format to something else
  gets a 400 on upload until it maps the id to a safe segment.
- The stored file name is rebuilt: the original name's stem reduced to letters, digits,
  underscores and hyphens, a random suffix, and the detected type's extension. The original name
  is kept only as the `originalName` label. On `local` the suffix is a full random UUID, because
  `/uploads` serves a public file to anyone who has its URL.
- Every provider applies the folder rule and the name rebuild itself when it builds an object
  key, so they hold for code that calls a provider directly.
- The `local` provider also resolves every path it writes, reads, deletes or links and refuses
  one that is outside `LOCAL_STORAGE_PATH`, including through a symbolic link inside it: before it
  creates a folder, and on the parent folder of a file it deletes, probes or links.
  `LOCAL_STORAGE_PATH` itself may be a link.

Files stored before these rules existed are not touched and stay readable: reading, linking and
deleting check only that the file is inside the storage root, not the upload rules.

**Admin data browser.** A stored file's `provider`, `providerFileId`, `url`, `publicUrl`
and `isPublic` are read-only in generated CRUD (`/// @crudReadOnly`): they are written only by an upload. Because
three of them are required, a `StoredFile` cannot be created from the data browser, which says so
on its create page; the other fields stay editable.

## Public and private files

`StoredFile.isPublic` records whether a file was uploaded for anyone to see. Avatars and
organization logos are; everything sent through `uploadFile` is not.

**Public files** have an address that does not change, in `url` and `publicUrl`, for an `<img>`. Where
the provider has permanent public URLs (a CDN, Cloudinary, ImageKit, GCS) it is the provider's. On a
private S3 bucket it is the API's own route, `GET /api/files/<StoredFile id>`:

- It answers `302` to a presigned URL that works for 5 minutes, with
  `Cache-Control: private, max-age=240`, so a browser reuses the redirect but never an expired one.
- It needs no session. The id is a random UUID, and anyone who has it can see the file.
- An unknown id and a file that is not public get the same 404.

The stored address starts with the API's public origin, so `API_URL` must be set to it. Outside
local development the API refuses to start on a private bucket without one.

**Files from before the column.** The migration marks the files in use as an avatar or a logo, and the
ones a cloud provider gave a public URL. An avatar uploaded while the previous release was still
serving during that deploy is missed. Run this once the old instances have stopped; running it again
is harmless:

```sql
UPDATE "StoredFile" AS file SET "isPublic" = true
WHERE EXISTS (SELECT 1 FROM "User" WHERE "User"."avatarId" = file."id")
   OR EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."logoId" = file."id");
```

An installation that already kept files in a private S3 bucket has object URLs stored, which answer 403.
Point its public files at the route, with your API's public origin in place of the example:

```sql
UPDATE "StoredFile"
SET "url" = 'https://api.example.com/api/files/' || "id",
    "publicUrl" = 'https://api.example.com/api/files/' || "id"
WHERE "provider" = 'S3' AND "isPublic";
```

Do not run the second one on a bucket whose files are read through a CDN.

**Private files** are read through the `getSignedUrl(uploadId, expiresIn)` query, for the file's owner
or a member of its organization. `expiresIn` is in seconds, from 60 seconds to 24 hours, 1 hour by
default. Their `url` is not a way to open them.

## `local` is for development only

`local` writes files to the API container's own disk and serves them from `/uploads`. On Railway
(and any host that rebuilds the container on deploy) that disk is thrown away on every redeploy and
restart, so every uploaded file is lost, while the database still points at it. Pick one of the other providers
for any deployed environment.

Outside `NODE_ENV=development` and `test` the API refuses to start when `STORAGE_PROVIDER` is unset or
`local`, and `pnpm prisma:deploy` stops before it migrates. Set `STORAGE_ALLOW_LOCAL=true` where losing
uploads is fine (a preview environment) or where `LOCAL_STORAGE_PATH` is a persistent volume.

Files under `/uploads` are served with `X-Content-Type-Options: nosniff` and their own
`Content-Security-Policy` (`default-src 'none'; sandbox`). PNG, JPEG, GIF, WebP and AVIF files are
served inline, so an `<img>` shows them; every other file is a download
(`Content-Disposition: attachment`). A request that names a path outside the directory (`..`, encoded or
not) is refused without the filesystem being touched, and one that a symbolic link places outside
it, or whose link cannot be resolved, is refused too. Both get the API's ordinary not-found
response, the same as a missing file, so the route says nothing about what exists elsewhere.
Dotfiles and directory indexes are not served. The route serves a file only when it is public or when
the link is signed (`getSignedUrl` adds an expiry and a signature keyed with `JWT_SECRET`); anything
else gets that same not-found response.

## S3 and S3-compatible storage

`s3` works with AWS S3 and with S3-compatible services (MinIO, Cloudflare R2, DigitalOcean Spaces,
Railway Storage Buckets). For anything other than AWS, set `AWS_S3_ENDPOINT` to the service's S3
endpoint. Set `AWS_S3_FORCE_PATH_STYLE=true` only for a service that needs path-style URLs
(`https://host/bucket/key`), such as MinIO; leave it `false` for virtual-hosted ones
(`https://bucket.host/key`). `AWS_S3_CDN_URL`, when set, is used as the base of returned file URLs.

**Private or public bucket.** The bucket is treated as private unless `AWS_S3_CDN_URL` is set.
`AWS_S3_PRIVATE=true` or `false` overrides that. On a private bucket the API sends no ACL, never stores
or returns an object's own URL, and serves public files through `/api/files/<id>`. That also works on a
bucket that allows public reads, so nothing has to change for one. Set `AWS_S3_PRIVATE=false` only to
keep putting permanent object URLs in an `<img>` without a CDN; the bucket must then accept the
`public-read` ACL. Files uploaded earlier keep the URL they were stored with.

With `AWS_S3_ENDPOINT` set, the client sends checksums only where S3 requires them. The SDK's default
would put the checksum of an empty body into a presigned upload URL, which some services then reject.

### Railway Storage Buckets

A Railway bucket is S3-compatible. Create one in the project, then set these on the API service,
using references to the bucket's own variables (shown on its Credentials tab) so a credential
reset reaches the API on its next deploy. `<bucket>` is the bucket's name in the project:

```bash
STORAGE_PROVIDER=s3
AWS_S3_ENDPOINT=${{<bucket>.ENDPOINT}}
AWS_S3_BUCKET=${{<bucket>.BUCKET}}
AWS_ACCESS_KEY_ID=${{<bucket>.ACCESS_KEY_ID}}
AWS_SECRET_ACCESS_KEY=${{<bucket>.SECRET_ACCESS_KEY}}
AWS_S3_REGION=${{<bucket>.REGION}}
AWS_S3_FORCE_PATH_STYLE=false
```

Railway buckets use virtual-hosted URLs, so path style stays off. A bucket created before Railway
switched to virtual-hosted URLs may need path style; its Credentials tab says which.

Railway buckets are private only: there is no public read access, and a `public-read` ACL is accepted
and ignored. Leave `AWS_S3_CDN_URL` unset and the API serves avatars and logos through
`/api/files/<id>` (see "Public and private files"). Files an installation kept on `local` before the
switch are already gone, so users upload them again; there is nothing to migrate.
