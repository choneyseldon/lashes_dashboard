# Lashes Dashboard

A private dashboard for two admins to manage lash styles, stock and orders.

- **Lash styles:** name, description, price, stock and one sample photo. Use + and − for quick stock changes. Low stock is flagged.
- **Orders:** customer name, contact number, pickup or delivery, location (required for delivery), lash style, quantity, status and notes.
  - A new order takes its quantity out of stock automatically, and can't take more than you have.
  - **Delivered / Picked up** removes the order. Stock stays reduced, since the lashes were sold.
  - **Cancel** removes the order and puts the stock back.
- Changes made by one admin show up live on the other admin's screen.

**Stack:** plain HTML/JS on **Vercel**, with **Supabase** for the database, logins and photo storage. Both are free.

```
public/                 the website (index.html, app.js, style.css)
scripts/build-config.mjs  writes public/config.js from Vercel env vars at build time
supabase/migrations/    database tables, rules, stock functions, photo bucket
supabase/add_admins.sql run once to allow your two admin emails
vercel.json             tells Vercel how to build
```

---

## Installation

### 1. Supabase: create the database
**If your Supabase GitHub integration has "Deploy to production" turned on**, the migration in `supabase/migrations/` runs automatically when it's pushed to `main`. Check that it worked under **Table Editor**: you should see the tables `admins`, `products` and `orders`. Under **Storage** you should see a bucket called `product-photos`.

**If those tables are not there**, open **SQL Editor → New query**, paste the whole of `supabase/migrations/20261217000000_init.sql` and click **Run**.

### 2. Supabase: create the two admin logins
1. **Authentication → Users → Add user → Create new user**. Enter an email and password, and tick **Auto Confirm User**. Repeat for the second admin.
2. **SQL Editor:** open `supabase/add_admins.sql`, replace the two example emails with the real ones (in lowercase), and run it.
3. **Authentication → Sign In / Providers:** turn **off** "Allow new users to sign up", so nobody else can make an account.

### 3. Vercel: add the Supabase keys
In Supabase, go to **Project Settings → API Keys** (on older dashboards, **Project Settings → API**) and copy:
- the **Project URL**, `https://xxxx.supabase.co`
- the **publishable key** (`sb_publishable_…`), or the **anon public** key on older projects

In Vercel, open the **lashes-dashboard** project and go to **Settings → Environment Variables**. Add:

| Name | Value |
|---|---|
| `SUPABASE_URL` | your Project URL |
| `SUPABASE_PUBLISHABLE_KEY` | your publishable / anon key |

Never use the **secret** or **service_role** key here. The build refuses it on purpose.

If you have connected Supabase to Vercel through Vercel's **Integrations** page, these variables are already set and you can skip this step.

Optional: `CURRENCY` (default `Nu.`) and `LOW_STOCK` (default `5`).

### 4. Vercel: deploy
Go to **Deployments**, open the latest one, and choose **⋯ → Redeploy**. From now on, every push to `main` deploys automatically.

Open the `…vercel.app` link and sign in with one of the admin emails. On a phone, choose **Add to Home Screen** so it opens like an app.

---

## Good to know
- **Free limits:** 500 MB database and 1 GB photo storage. Photos are shrunk before upload.
- **Free Supabase projects pause after 7 days with no activity.** Daily use keeps the project awake. If it does pause, click **Restore** in Supabase. Your data is kept.
- **Changing an admin:** create the new user, add their email to `admins`, then delete the old user and run:
  ```sql
  delete from public.admins where email = 'old@example.com';
  ```
- A lash style can't be deleted while it still has open orders.
