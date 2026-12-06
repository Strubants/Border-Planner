# Enable accounts and device sync

Changes are cached on the device and sync to Supabase when online. The cloud copy is authoritative for each account, so sign in with the same account on every device.

Plant and border photos are resized and stored in the same private garden record and backups; no Storage bucket or SQL migration is needed. Older single border photos remain available. Many photos increase backup size, sync traffic and database usage; sync errors are shown in Account while the local copy remains on the device.

## 1. Use the built-in Supabase project

The app uses the project configured in [`cloud-sync.js`](./cloud-sync.js). Garden records, including saved addresses and photos, are stored in that project.

## 2. Create the private data table

In the Supabase dashboard, open **SQL Editor**, paste the contents of [`supabase-schema.sql`](./supabase-schema.sql), and run it.

The table uses Row Level Security, and its policies only allow the signed-in user to access the row whose `user_id` matches their Supabase account. The save function checks a revision number so an older device cannot silently overwrite a newer cloud copy.

## 3. Configure email authentication

In **Authentication → URL Configuration**, set the site URL to:

`https://strubants.github.io/Border-Planner/`

Add the same URL to the allowed redirect URLs. Enable the Email provider. If email confirmation is enabled, confirm the registration email before signing in to the app.

## 4. Connect each device

The built-in Supabase connection is used automatically on every device; users do not need to configure it.

The publishable/anon key is intended for browser apps; Row Level Security protects user records. **Never paste a `service_role` or secret key into the app.**

Create an account and confirm its email if requested. After signing in:

- If the account has no cloud garden yet, explicitly choose **Import this device to new cloud garden** or **Start empty**.
- On other devices, the existing cloud garden loads automatically; it cannot be replaced using the device upload button.

When a different cloud garden replaces a non-empty local copy, the local version is preserved on that device, including unsynced changes. In **Account**, select a preserved local copy and export it as a normal backup. Preserved copies are device-local, not synced. Importing a backup explicitly replaces the current garden and then syncs it to the cloud.

## Local development

For a local test server, configure that server's own origin in Supabase's allowed redirect URLs.
