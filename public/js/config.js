// Site settings. Edit this file to turn on accounts that work across devices.
//
// Math Trainer runs as plain static files (for example on GitHub Pages). Without an account service,
// "Save my progress" keeps the account in the browser on that one device. To let students sign in
// on any device, create a free Supabase project, run supabase/setup.sql in it, and paste its
// Project URL and its public "anon" key below. See docs/accounts-supabase.md for the steps.
//
// Both values are meant to be public: the anon key only allows what the database rules in
// setup.sql allow (each student can read and write their own progress, and nothing else).
// Never put the "secret" or "service_role" key here: it bypasses every rule.

export const CLOUD = Object.freeze({
  // e.g. 'https://abcdefghijklmnop.supabase.co'
  supabaseUrl: '',
  // the public key from Project Settings → API Keys: the "publishable" key (sb_publishable_…)
  // or the older "anon" key. Both are safe to publish.
  supabaseAnonKey: '',
  // Students sign in with a nickname, never an email. Supabase needs an email-shaped name, so each
  // nickname is stored as <nickname>@<this domain>. No email is ever sent to it. Change this only
  // before the first student signs up.
  accountDomain: 'students.mathtrainer.invalid',
});

/** True when the cross-device account service is set up. */
export const cloudEnabled = () => Boolean(CLOUD.supabaseUrl && CLOUD.supabaseAnonKey);
