ALTER TABLE public.asset
  ADD COLUMN IF NOT EXISTS in_service_date DATE;

CREATE TABLE IF NOT EXISTS public.master_product_sparepart (
  id_master_product INTEGER NOT NULL REFERENCES public.master_product(id) ON DELETE CASCADE,
  id_master_sparepart INTEGER NOT NULL REFERENCES public.master_sparepart(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_master_product, id_master_sparepart)
);

CREATE INDEX IF NOT EXISTS idx_master_product_sparepart_part
  ON public.master_product_sparepart(id_master_sparepart);