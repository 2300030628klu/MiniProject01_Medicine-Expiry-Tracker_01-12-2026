-- ============================================================================
-- MedTrack AI — Tier 3 Database Schema (Supabase PostgreSQL)
-- Run this script inside the Supabase SQL Editor to create the medicines table
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS public.medicines (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    role TEXT NOT NULL CHECK (role IN ('shopkeeper', 'patient')),
    tablet_name TEXT NOT NULL,
    batch_number TEXT DEFAULT '',
    qr_or_serial_text TEXT DEFAULT '',
    expiry_date DATE NOT NULL,
    contact_email TEXT DEFAULT '',
    contact_phone TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes optimized for FEFO (First-Expired, First-Out) sorting & portal filtering
CREATE INDEX IF NOT EXISTS idx_medicines_expiry_date_fefo
    ON public.medicines (expiry_date ASC);

CREATE INDEX IF NOT EXISTS idx_medicines_role_expiry_fefo
    ON public.medicines (role, expiry_date ASC);

-- Row Level Security (RLS)
-- By default, the FastAPI backend connects using the Supabase Service Role Key
-- (which bypasses RLS). If you connect using the anon key for prototyping,
-- uncomment the policy below or scope it to authenticated users.
ALTER TABLE public.medicines ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow backend full access to medicines" ON public.medicines;
CREATE POLICY "Allow backend full access to medicines"
    ON public.medicines
    FOR ALL
    USING (true)
    WITH CHECK (true);

COMMENT ON TABLE public.medicines IS 'Stores scanned medicine packets for Shopkeeper FEFO inventory and Patient home cabinets.';
