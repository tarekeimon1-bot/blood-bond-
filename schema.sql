-- রক্ত বন্ধু (Blood Bond) — Supabase schema
-- এই ফাইলটা Supabase Dashboard -> SQL Editor -এ পেস্ট করে "Run" করবেন (একবারই, প্রথম সেটআপে)।
-- এটা একটাই টেবিল ব্যবহার করে (kv), যাতে আগের অ্যাপের সব ডেটা-গঠন (donors, requests, hospitals ...)
-- অপরিবর্তিত থাকে — শুধু সংরক্ষণের জায়গা পাল্টায়।

-- ========== ১. অ্যাডমিন তালিকা ==========
-- এখানে নিজের Supabase user id বসাবেন (ধাপ জানানো হয়েছে README_DEPLOY.md-তে)।
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

alter table public.admins enable row level security;
-- admins টেবিল নিজে কেউ পড়তে/লিখতে পারবে না (ভেতর থেকে ফাংশন দিয়ে চেক হবে)।

create or replace function public.is_admin()
returns boolean
language sql
security definer
stable
as $$
  select exists (select 1 from public.admins a where a.user_id = auth.uid());
$$;

-- ========== ২. মূল ডেটা টেবিল ==========
create table if not exists public.kv (
  collection text not null,
  doc_id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (collection, doc_id)
);

alter table public.kv enable row level security;

-- টেবিল-লেভেল অনুমতি (RLS নীতির পাশাপাশি এটাও লাগবে, নাহলে "permission denied for table kv" আসবে)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.kv to anon, authenticated;
-- এটা না থাকলে "কে অ্যাডমিন" তা চেক করা যাবে না (admins টেবিল নিজে কাউকে পড়তে দেওয়া হয় না)
grant execute on function public.is_admin() to anon, authenticated;

-- পাবলিক-পঠনযোগ্য তালিকা (সবাই দেখতে পারবে, sign-in করা থাকলেই): hospitals, flags, donors, volunteers, requests, camps, campRegs
create policy kv_select_public on public.kv
  for select
  using (
    collection in ('hospitals','flags','donors','volunteers','requests','camps','campRegs')
    or (collection in ('reports','priv') and (is_admin() or doc_id = auth.uid()::text))
    or (collection = 'adminLog' and is_admin())
  );

-- Admin-only লেখা: hospitals, flags, adminLog
create policy kv_write_admin on public.kv
  for all
  using (
    (collection in ('hospitals','flags','adminLog') and is_admin())
    or (collection in ('donors','volunteers','requests','camps','campRegs','reports','priv')
        and (doc_id = auth.uid()::text or is_admin()))
  )
  with check (
    (collection in ('hospitals','flags','adminLog') and is_admin())
    or (collection in ('donors','volunteers','requests','camps','campRegs','reports','priv')
        and (doc_id = auth.uid()::text or is_admin()))
  );

-- Realtime (লাইভ আপডেট) চালু করা
alter publication supabase_realtime add table public.kv;

-- ========== ৩. নিজেকে Admin বানানো ==========
-- প্রথমে সাইটে নিজের ইমেইল দিয়ে Sign up করুন, তারপর এখানে লিখুন (আপনার ইমেইলটা বসান):
-- insert into public.admins (user_id)
-- select id from auth.users where email = 'YOUR-EMAIL@example.com';
