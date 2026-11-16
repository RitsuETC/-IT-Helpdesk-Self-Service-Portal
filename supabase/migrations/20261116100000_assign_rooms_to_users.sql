ALTER TABLE public.login
  ADD COLUMN IF NOT EXISTS id_ruangan INTEGER REFERENCES public.unit(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_login_id_ruangan
  ON public.login(id_ruangan);