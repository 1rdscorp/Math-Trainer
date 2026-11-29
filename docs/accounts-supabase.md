# Accounts that work on every device (Supabase)

Math Trainer is plain static files, so it can run on GitHub Pages. Out of the box, "Save my progress"
keeps an account in the browser on one device. To let students sign in on **any** phone, tablet or
computer, connect a free [Supabase](https://supabase.com) project. The site stays on GitHub Pages,
and there is no server for you to run.

Students still sign in with a **nickname and a secret word**: no email address or real name is asked
for.

## One-time setup (about 10 minutes)

1. **Create a project.** Sign up at supabase.com and click **New project**. Pick a region near your
   students and choose any database password (the app never uses it). Wait until the project is ready.

2. **Create the table and its rules.** Open **SQL Editor → New query**, paste the whole of
   [`supabase/setup.sql`](../supabase/setup.sql) and click **Run**. You should see "Success". This
   creates one table, `progress`, and rules so each student can read and change only their own
   progress.

3. **Turn off email confirmation.** Open **Authentication → Sign In / Providers → Email**:
   - **Enable Email provider**: on.
   - **Confirm email**: **off**. Students have no real email address, so nothing could be confirmed.
   - Under **Authentication → Sign In / Providers**, make sure **Allow new users to sign up** is on.

4. **Allow a whole class to sign up at once (recommended).** In **Authentication → Rate Limits**,
   raise **Rate limit for sign-ups and sign-ins** (per 5 minutes per IP address) to about **150**. A
   class on one school network shares one IP address, and the default is meant for a single person.

5. **Copy two public values.** Open **Project Settings → API Keys** (or **Data API**):
   - the **Project URL**, like `https://abcdefghijklmnop.supabase.co`;
   - the **publishable** key (`sb_publishable_…`) or, on older projects, the **anon public** key.

   Do **not** use the `secret` or `service_role` key: it bypasses every rule.

6. **Put them in the app.** Edit [`public/js/config.js`](../public/js/config.js):

   ```js
   supabaseUrl: 'https://abcdefghijklmnop.supabase.co',
   supabaseAnonKey: 'sb_publishable_…',
   ```

   Commit the change to `main` (or merge a pull request). GitHub Pages republishes the site in about a
   minute.

7. **Check it.** Open the site, click **Save my progress**, and create an account. The window should say
   "Your progress is saved to your account, so you can sign in on another phone or computer". Sign in
   with the same nickname on another device: the same points appear. In Supabase, **Table Editor →
   progress** now has one row.

## Good to know

- **The two values are public on purpose.** Anyone can see them in the site's files. They only allow
  what the rules in `setup.sql` allow: a signed-in student reads and writes their own row, and
  nothing else.
- **Free projects pause after a week with no use.** If nobody uses the site for 7 days, Supabase pauses
  the project and sign-ins fail until you click **Restore** in the dashboard. Regular use keeps it
  awake. A paid plan never pauses.
- **Forgotten secret words.** There is no email, so there is no reset link. A teacher can delete the
  student under **Authentication → Users**, and the student makes a new account. The student's
  progress is deleted with the account.
- **Deleting an account.** Students can delete their own account and progress from the account
  window. It asks for the secret word first.
- **Seeing who has signed up.** **Authentication → Users** lists nicknames as
  `nickname@students.mathtrainer.invalid`. That address is not real and no email is ever sent to it.
- **Children's privacy.** Only a nickname, a secret word (stored hashed by Supabase) and the
  practice progress are kept. If you host this for children, you are responsible for meeting local
  privacy law (for example COPPA or GDPR). Choose a Supabase region that suits your rules.
- **Turning it off.** Empty the two values in `config.js` again. The site goes back to keeping
  accounts on each device. Accounts already in Supabase stay there until you delete the project.
