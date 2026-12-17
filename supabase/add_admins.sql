-- Run this once in Supabase > SQL Editor, AFTER creating the two users
-- under Authentication > Users. Use their emails in lowercase.
insert into public.admins (email) values
  ('admin1@example.com'),
  ('admin2@example.com');
