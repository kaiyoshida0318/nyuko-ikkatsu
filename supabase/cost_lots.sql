-- =====================================================================
-- 便ごとの原価（先入先出）用テーブル・関数
-- Supabase SQL Editor でこのファイルを丸ごと実行してください（再実行可）。
-- =====================================================================

-- 便（配送依頼書）
create table if not exists public.cost_shipments (
  shipment_id      text primary key,               -- 配送依頼書番号 P2026...-2147
  source_file      text,
  processed_at     timestamptz not null default now(),
  rate             numeric not null,                -- 配送依頼書レート
  goods_cny        numeric,
  option_cny       numeric,
  domestic_cny     numeric,
  intl_freight_jpy numeric,
  other_fee_jpy    numeric,
  chargeable_kg    numeric,
  intl_method      text,                            -- box / value
  total_jpy        numeric,
  allocated_jpy    numeric,
  ignored_jpy      numeric,
  unallocated_jpy  numeric,
  detail           jsonb,                           -- 明細・コード別内訳（監査用）
  created_by       uuid default auth.uid()
);

-- 便ごとの在庫（原価レイヤー）
create table if not exists public.cost_lots (
  id             bigserial primary key,
  product_code   text not null,
  lot_type       text not null default 'shipment'
                 check (lot_type in ('shipment', 'opening', 'adjust')),
  shipment_id    text references public.cost_shipments(shipment_id) on delete cascade,
  received_at    timestamptz not null default now(),
  qty_in         integer not null check (qty_in >= 0),
  qty_remaining  integer not null check (qty_remaining >= 0),
  unit_cost      numeric(14, 4),                    -- 1単位あたり原価（円）
  unit_goods     numeric(14, 4),
  unit_option    numeric(14, 4),
  unit_domestic  numeric(14, 4),
  unit_intl      numeric(14, 4),
  unit_other     numeric(14, 4),
  needs_review   boolean not null default false,
  note           text,
  created_at     timestamptz not null default now()
);

-- 旧原価在庫を、最初に原価計算された便の原価で置き換えたときの便
alter table public.cost_lots add column if not exists revalued_shipment_id text;

create unique index if not exists cost_lots_shipment_uniq
  on public.cost_lots (lower(product_code), shipment_id)
  where lot_type = 'shipment';
create index if not exists cost_lots_code_fifo_idx
  on public.cost_lots (lower(product_code), received_at, id);

-- 前の便の原価への上乗せ（本体は前の便で入庫済みで、袋・付属品だけが後の便で届いたとき）
--   後から届いた分の費用を、本体が入った便の1単位原価に足す。在庫数は変えない。
--   同じ商品・同じ便（費用が載っていた便）の上乗せは1回だけ（再実行しても二重に足さない）。
create table if not exists public.cost_lot_supplements (
  id                  bigserial primary key,
  product_code        text not null,
  source_shipment_id  text not null,               -- 袋・付属品が届いた便
  target_shipment_id  text not null,               -- 本体が入った便（原価を足した便）
  target_lot_id       bigint,
  qty_in              integer not null,            -- 足した時点の、本体の便の入庫数
  total_jpy           numeric not null,            -- 後から届いた分の費用の合計
  unit_added          numeric(14, 4) not null,     -- 1単位あたりに足した額
  unit_goods          numeric(14, 4),
  unit_option         numeric(14, 4),
  unit_domestic       numeric(14, 4),
  unit_intl           numeric(14, 4),
  unit_other          numeric(14, 4),
  unit_cost_before    numeric(14, 4),
  unit_cost_after     numeric(14, 4),
  line_nos            text,                        -- 配送依頼書の行番号
  created_at          timestamptz not null default now(),
  created_by          uuid default auth.uid()
);
create unique index if not exists cost_lot_supplements_uniq
  on public.cost_lot_supplements (lower(product_code), source_shipment_id);

-- 入数マスタ（1行に複数コードがある行の按分用）
create table if not exists public.cost_unit_rules (
  product_code_lc  text primary key,
  product_code     text not null,
  pieces_per_unit  numeric not null check (pieces_per_unit > 0),
  note             text,
  updated_at       timestamptz not null default now(),
  updated_by       uuid default auth.uid()
);

-- 共有資材ルール（商品コードのない行。注文番号+商品番号で識別）
create table if not exists public.cost_material_rules (
  order_no     text not null,
  item_no      text not null,
  allocations  jsonb not null default '[]'::jsonb,  -- [{"productCode":"x","qtyPerUnit":1}]
  ignore       boolean not null default false,      -- true = 原価に含めない
  note         text,
  updated_at   timestamptz not null default now(),
  updated_by   uuid default auth.uid(),
  primary key (order_no, item_no)
);

-- 在庫照合ログ
create table if not exists public.cost_stock_log (
  id               bigserial primary key,
  product_code     text not null,
  logged_at        timestamptz not null default now(),
  event            text not null,                  -- receipt / sync
  shipment_id      text,
  ne_stock         integer,
  lots_qty_before  integer,
  consumed         integer not null default 0,
  adjusted         integer not null default 0,
  opening          integer not null default 0,
  added            integer not null default 0,
  detail           jsonb
);
create index if not exists cost_stock_log_code_idx
  on public.cost_stock_log (lower(product_code), logged_at desc);

-- 出入りの金額（在庫金額計算くんの「在庫推移(表)」の入庫・出荷に使う）。この列を足す前の記録は空
alter table public.cost_stock_log
  add column if not exists added_value    numeric,   -- 入庫一括で登録した分の金額（数量 × 便の原価）
  add column if not exists adjusted_value numeric,   -- 在庫増の調整の金額
  add column if not exists opening_value  numeric,   -- 旧原価在庫の登録の金額
  add column if not exists consumed_value numeric;   -- 古い便から差し引いた分の金額（先入先出の出荷原価）

-- ---------------------------------------------------------------------
-- RLS：ログイン済みユーザー（入庫一括と同じSupabase Auth）のみ
-- ---------------------------------------------------------------------
alter table public.cost_shipments      enable row level security;
alter table public.cost_lots           enable row level security;
alter table public.cost_unit_rules     enable row level security;
alter table public.cost_material_rules enable row level security;
alter table public.cost_stock_log      enable row level security;
alter table public.cost_lot_supplements enable row level security;

do $$
declare t text;
begin
  foreach t in array array['cost_shipments','cost_lots','cost_unit_rules','cost_material_rules','cost_stock_log','cost_lot_supplements'] loop
    execute format('drop policy if exists %I on public.%I', t || '_authenticated_all', t);
    execute format(
      'create policy %I on public.%I for all to authenticated using (true) with check (true)',
      t || '_authenticated_all', t
    );
  end loop;
end $$;

grant select, insert, update, delete on
  public.cost_shipments, public.cost_lots, public.cost_unit_rules,
  public.cost_material_rules, public.cost_stock_log, public.cost_lot_supplements
  to authenticated, service_role;
grant usage, select on sequence public.cost_lots_id_seq, public.cost_stock_log_id_seq,
  public.cost_lot_supplements_id_seq
  to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 1商品の在庫照合（先入先出）
--   NE在庫 < 便の残数合計 → 差分を古い便から消費（旧原価在庫がいちばん古い扱い）
--   NE在庫 > 便の残数合計 → 通常：差分を「調整」として追加（最新の原価）
--                            過去の便の登録（p_backfill）：差分は便より前からあった在庫なので「旧原価在庫」として追加
--   便が1つもない → NE在庫を「旧原価在庫」として作成（NEの現在原価。最初の便の原価計算で置き換わる）
--   旧原価在庫（lot_type = 'opening'）の登録日は、どの便よりも前になるよう 2000-01-01 に固定する
--   （在庫一覧で便より下に並び、「いちばん新しい在庫の原価」を探すときにも便が優先される）
-- ---------------------------------------------------------------------
drop function if exists public.cost__reconcile(text, integer, numeric, text, text);
create or replace function public.cost__reconcile(
  p_code        text,
  p_stock       integer,
  p_cost_price  numeric,
  p_event       text,
  p_shipment_id text default null,
  p_backfill    boolean default false
) returns jsonb
language plpgsql
as $$
declare
  v_lots_qty   integer;
  v_lot_count  integer;
  v_stock      integer;
  v_diff       integer;
  v_take       integer;
  v_consumed   integer := 0;
  v_adjusted   integer := 0;
  v_opening    integer := 0;
  v_consumed_value numeric := 0;
  v_adjusted_value numeric := 0;
  v_opening_value  numeric := 0;
  v_latest     numeric;
  r            record;
begin
  -- 同じ商品の照合が同時に走らないようにする（旧原価在庫・調整の二重作成防止）
  perform pg_advisory_xact_lock(hashtext(lower(p_code)));

  select coalesce(sum(qty_remaining), 0), count(*)
    into v_lots_qty, v_lot_count
    from public.cost_lots
   where lower(product_code) = lower(p_code);

  if p_stock is null then
    insert into public.cost_stock_log(product_code, event, shipment_id, ne_stock, lots_qty_before, detail)
    values (p_code, p_event, p_shipment_id, null, v_lots_qty,
            jsonb_build_object('warning', 'NE在庫が取得できなかったため照合していません'));
    return jsonb_build_object('product_code', p_code, 'skipped', true);
  end if;

  v_stock := greatest(p_stock, 0);

  if v_lot_count = 0 then
    if v_stock > 0 then
      insert into public.cost_lots(product_code, lot_type, received_at, qty_in, qty_remaining, unit_cost, needs_review, note)
      values (p_code, 'opening', timestamptz '2000-01-01 00:00:00+09', v_stock, v_stock, p_cost_price,
              (p_cost_price is null or p_cost_price <= 0),
              '旧原価在庫（NEの在庫数・原価から作成）');
      v_opening := v_stock;
      v_opening_value := v_stock * coalesce(p_cost_price, 0);
    end if;
  elsif v_lots_qty > v_stock then
    v_diff := v_lots_qty - v_stock;
    for r in
      select id, qty_remaining, unit_cost
        from public.cost_lots
       where lower(product_code) = lower(p_code) and qty_remaining > 0
       order by (lot_type <> 'opening'), received_at, id
       for update
    loop
      exit when v_diff <= 0;
      v_take := least(v_diff, r.qty_remaining);
      update public.cost_lots set qty_remaining = qty_remaining - v_take where id = r.id;
      v_diff := v_diff - v_take;
      v_consumed := v_consumed + v_take;
      v_consumed_value := v_consumed_value + v_take * coalesce(r.unit_cost, 0);
    end loop;
  elsif v_lots_qty < v_stock and p_backfill then
    insert into public.cost_lots(product_code, lot_type, received_at, qty_in, qty_remaining, unit_cost, needs_review, note)
    values (p_code, 'opening', timestamptz '2000-01-01 00:00:00+09',
           v_stock - v_lots_qty, v_stock - v_lots_qty, p_cost_price,
           (p_cost_price is null or p_cost_price <= 0),
           '旧原価在庫（登録した過去の便より前からあった分）');
    v_opening := v_stock - v_lots_qty;
    v_opening_value := (v_stock - v_lots_qty) * coalesce(p_cost_price, 0);
  elsif v_lots_qty < v_stock then
    select unit_cost into v_latest
      from public.cost_lots
     where lower(product_code) = lower(p_code) and unit_cost is not null
     order by received_at desc, id desc
     limit 1;
    insert into public.cost_lots(product_code, lot_type, qty_in, qty_remaining, unit_cost, needs_review, note)
    values (p_code, 'adjust', v_stock - v_lots_qty, v_stock - v_lots_qty,
            coalesce(v_latest, p_cost_price), (coalesce(v_latest, p_cost_price) is null),
            'NE在庫が便の残数より多い分（返品・棚卸増など）');
    v_adjusted := v_stock - v_lots_qty;
    v_adjusted_value := (v_stock - v_lots_qty) * coalesce(v_latest, p_cost_price, 0);
  end if;

  insert into public.cost_stock_log(product_code, event, shipment_id, ne_stock, lots_qty_before, consumed, adjusted, opening,
                                    consumed_value, adjusted_value, opening_value)
  values (p_code, p_event, p_shipment_id, v_stock, v_lots_qty, v_consumed, v_adjusted, v_opening,
          v_consumed_value, v_adjusted_value, v_opening_value);

  return jsonb_build_object(
    'product_code', p_code, 'ne_stock', v_stock, 'lots_qty_before', v_lots_qty,
    'consumed', v_consumed, 'adjusted', v_adjusted, 'opening', v_opening
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 入庫一括から呼ぶ：便の登録 + 在庫照合 + 新しい便の追加（1トランザクション）
-- p = {
--   "mode":      "receipt"（通常の入庫）| "backfill"（過去の便を原価だけ登録）,
--   "shipments": [{shipment_id, source_file, rate, goods_cny, ..., detail}],
--   "lots":      [{product_code, shipment_id, qty, unit_cost, unit_goods, unit_option,
--                  unit_domestic, unit_intl, unit_other, needs_review, note, received_at}],
--   "stock":     [{product_code, stock_quantity, cost_price}]
--                 receipt：NEアップロード直前の在庫（入庫分を含まない）
--                 backfill：今のNE在庫（過去の便の分はすでに含まれている）
--   "supplements": [{product_code, source_shipment_id, total_jpy, goods, option, domestic, intl, other, line_nos}]
--                 前の便の原価への上乗せ（袋・付属品だけが後の便で届いたとき）。
--                 その商品の、source_shipment_id より前でいちばん新しい便の原価に「費用 ÷ その便の入庫数」を足す。
--                 在庫数は変えない。結果は戻り値の supplements に入る（added / already / no_target）
-- }
-- receipt ：照合 → 便を追加（登録日は今）
-- backfill：便を追加（登録日は配送依頼書の日付）→ 照合（足りない分は旧原価在庫としていちばん古い位置へ）
-- どちらも最後に、まだ置き換えていない旧原価在庫の原価を、今回登録したいちばん古い便の原価で置き換える。
-- 同じ便・同じ商品がすでに登録済みならスキップ（再実行しても二重登録しない）
-- ---------------------------------------------------------------------
drop function if exists public.cost_register_receipt(jsonb);
create or replace function public.cost_register_receipt(p jsonb)
returns jsonb
language plpgsql
as $$
declare
  s            jsonb;
  l            jsonb;
  v_code       text;
  v_stock      jsonb;
  v_mode       text := coalesce(p->>'mode', 'receipt');
  v_backfill   boolean := coalesce(p->>'mode', 'receipt') = 'backfill';
  v_results    jsonb := '[]'::jsonb;
  v_registered integer := 0;
  v_skipped    integer := 0;
  v_revalued   integer := 0;
  v_rec        jsonb;
  v_id         bigint;
  v_ids        bigint[];
  v_first      record;
  v_count      integer;
  sp           jsonb;
  v_target     record;
  v_supp       jsonb := '[]'::jsonb;
  v_ug         numeric;
  v_uo         numeric;
  v_ud         numeric;
  v_ui         numeric;
  v_ux         numeric;
  v_add        numeric;
  v_note       text;
begin
  if v_mode not in ('receipt', 'backfill') then
    raise exception 'mode は receipt か backfill を指定してください: %', v_mode;
  end if;

  for s in select * from jsonb_array_elements(coalesce(p->'shipments', '[]'::jsonb)) loop
    insert into public.cost_shipments(
      shipment_id, source_file, rate, goods_cny, option_cny, domestic_cny,
      intl_freight_jpy, other_fee_jpy, chargeable_kg, intl_method,
      total_jpy, allocated_jpy, ignored_jpy, unallocated_jpy, detail)
    values (
      s->>'shipment_id', s->>'source_file', (s->>'rate')::numeric,
      (s->>'goods_cny')::numeric, (s->>'option_cny')::numeric, (s->>'domestic_cny')::numeric,
      (s->>'intl_freight_jpy')::numeric, (s->>'other_fee_jpy')::numeric,
      (s->>'chargeable_kg')::numeric, s->>'intl_method',
      (s->>'total_jpy')::numeric, (s->>'allocated_jpy')::numeric,
      (s->>'ignored_jpy')::numeric, (s->>'unallocated_jpy')::numeric, s->'detail')
    on conflict (shipment_id) do nothing;
  end loop;

  for v_code in
    select distinct on (lower(x->>'product_code')) x->>'product_code'
      from jsonb_array_elements(coalesce(p->'lots', '[]'::jsonb)) x
     order by lower(x->>'product_code')
  loop
    -- この商品の便のうち未登録のものがなければスキップ
    if not exists (
      select 1
        from jsonb_array_elements(p->'lots') x
       where lower(x->>'product_code') = lower(v_code)
         and not exists (
           select 1 from public.cost_lots c
            where c.lot_type = 'shipment'
              and lower(c.product_code) = lower(v_code)
              and c.shipment_id = x->>'shipment_id')
    ) then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    select x into v_stock
      from jsonb_array_elements(coalesce(p->'stock', '[]'::jsonb)) x
     where lower(x->>'product_code') = lower(v_code)
     limit 1;

    if not v_backfill then
      v_rec := public.cost__reconcile(
        v_code,
        nullif(v_stock->>'stock_quantity', '')::numeric::integer,
        nullif(v_stock->>'cost_price', '')::numeric,
        'receipt', null, false);
    end if;

    v_ids := array[]::bigint[];
    for l in
      select x from jsonb_array_elements(p->'lots') x
       where lower(x->>'product_code') = lower(v_code)
       order by x->>'shipment_id'
    loop
      if (l->>'qty')::integer <= 0 then continue; end if;
      v_id := null;
      insert into public.cost_lots(
        product_code, lot_type, shipment_id, received_at, qty_in, qty_remaining,
        unit_cost, unit_goods, unit_option, unit_domestic, unit_intl, unit_other,
        needs_review, note)
      values (
        l->>'product_code', 'shipment', l->>'shipment_id',
        case when v_backfill then coalesce(nullif(l->>'received_at', '')::timestamptz, now()) else now() end,
        (l->>'qty')::integer, (l->>'qty')::integer,
        (l->>'unit_cost')::numeric, (l->>'unit_goods')::numeric, (l->>'unit_option')::numeric,
        (l->>'unit_domestic')::numeric, (l->>'unit_intl')::numeric, (l->>'unit_other')::numeric,
        coalesce((l->>'needs_review')::boolean, false),
        case when v_backfill then concat_ws(' / ', '過去の便を原価だけ登録', l->>'note') else l->>'note' end)
      on conflict do nothing
      returning id into v_id;
      if v_id is not null then
        v_ids := v_ids || v_id;
        v_registered := v_registered + 1;
      end if;
    end loop;

    if v_backfill then
      v_rec := public.cost__reconcile(
        v_code,
        nullif(v_stock->>'stock_quantity', '')::numeric::integer,
        nullif(v_stock->>'cost_price', '')::numeric,
        'backfill', null, true);
    end if;

    -- 照合ログに追加数と便を記録
    update public.cost_stock_log
       set added = added + coalesce((select sum(qty_in) from public.cost_lots where id = any(v_ids)), 0),
           added_value = coalesce(added_value, 0)
                         + coalesce((select sum(qty_in * coalesce(unit_cost, 0)) from public.cost_lots where id = any(v_ids)), 0),
           shipment_id = coalesce(shipment_id, (select min(shipment_id) from public.cost_lots where id = any(v_ids)))
     where id = (select max(id) from public.cost_stock_log where lower(product_code) = lower(v_code));

    -- 旧原価在庫の原価を、今回登録したいちばん古い便（要確認でないもの）の原価で置き換える（1回だけ）
    select * into v_first
      from public.cost_lots
     where id = any(v_ids) and not needs_review and unit_cost is not null
     order by received_at, shipment_id
     limit 1;
    if found then
      update public.cost_lots
         set unit_cost = v_first.unit_cost,
             unit_goods = v_first.unit_goods,
             unit_option = v_first.unit_option,
             unit_domestic = v_first.unit_domestic,
             unit_intl = v_first.unit_intl,
             unit_other = v_first.unit_other,
             needs_review = false,
             revalued_shipment_id = v_first.shipment_id,
             note = '旧原価在庫（原価は ' || v_first.shipment_id || ' の便から）'
       where lower(product_code) = lower(v_code)
         and lot_type = 'opening'
         and revalued_shipment_id is null;
      get diagnostics v_count = row_count;
      v_revalued := v_revalued + v_count;
    end if;

    v_results := v_results || jsonb_build_array(v_rec);
  end loop;

  -- 前の便の原価への上乗せ（袋・付属品だけが後の便で届いたとき）
  for sp in select * from jsonb_array_elements(coalesce(p->'supplements', '[]'::jsonb)) loop
    if coalesce(sp->>'product_code', '') = '' or coalesce(sp->>'source_shipment_id', '') = '' then continue; end if;

    if exists (
      select 1 from public.cost_lot_supplements c
       where lower(c.product_code) = lower(sp->>'product_code')
         and c.source_shipment_id = sp->>'source_shipment_id'
    ) then
      v_supp := v_supp || jsonb_build_array(jsonb_build_object(
        'product_code', sp->>'product_code', 'source_shipment_id', sp->>'source_shipment_id', 'status', 'already'));
      continue;
    end if;

    -- 本体が入った便：この商品の、費用が載っていた便より前でいちばん新しい便
    select * into v_target
      from public.cost_lots c
     where c.lot_type = 'shipment'
       and lower(c.product_code) = lower(sp->>'product_code')
       and c.shipment_id < sp->>'source_shipment_id'
       and c.qty_in > 0
     order by c.shipment_id desc
     limit 1;
    if not found then
      v_supp := v_supp || jsonb_build_array(jsonb_build_object(
        'product_code', sp->>'product_code', 'source_shipment_id', sp->>'source_shipment_id', 'status', 'no_target'));
      continue;
    end if;

    -- SQLで手作業で足してある場合（便のメモに、費用が載っていた便の番号と「上乗せ」がある）も、足し済みとして扱う
    if coalesce(v_target.note, '') like '%' || (sp->>'source_shipment_id') || '%上乗せ%' then
      v_supp := v_supp || jsonb_build_array(jsonb_build_object(
        'product_code', sp->>'product_code', 'source_shipment_id', sp->>'source_shipment_id',
        'target_shipment_id', v_target.shipment_id, 'status', 'already'));
      continue;
    end if;

    v_ug := round(coalesce((sp->>'goods')::numeric, 0)    / v_target.qty_in, 4);
    v_uo := round(coalesce((sp->>'option')::numeric, 0)   / v_target.qty_in, 4);
    v_ud := round(coalesce((sp->>'domestic')::numeric, 0) / v_target.qty_in, 4);
    v_ui := round(coalesce((sp->>'intl')::numeric, 0)     / v_target.qty_in, 4);
    v_ux := round(coalesce((sp->>'other')::numeric, 0)    / v_target.qty_in, 4);
    v_add := v_ug + v_uo + v_ud + v_ui + v_ux;
    v_note := '後から届いた付属品（' || (sp->>'source_shipment_id')
              || coalesce(' の' || nullif(sp->>'line_nos', '') || '番', '') || '）の費用 '
              || trim(to_char(v_add, 'FM999999990.0000')) || '円 を上乗せ';

    -- 本体の便と、その便の原価で置き換えた旧原価在庫の両方に足す
    update public.cost_lots c
       set unit_goods    = coalesce(c.unit_goods, 0)    + v_ug,
           unit_option   = coalesce(c.unit_option, 0)   + v_uo,
           unit_domestic = coalesce(c.unit_domestic, 0) + v_ud,
           unit_intl     = coalesce(c.unit_intl, 0)     + v_ui,
           unit_other    = coalesce(c.unit_other, 0)    + v_ux,
           unit_cost     = c.unit_cost + v_add,
           note          = concat_ws(' / ', nullif(c.note, ''), v_note)
     where lower(c.product_code) = lower(sp->>'product_code')
       and (c.id = v_target.id
            or (c.lot_type = 'opening' and c.revalued_shipment_id = v_target.shipment_id));

    insert into public.cost_lot_supplements(
      product_code, source_shipment_id, target_shipment_id, target_lot_id, qty_in, total_jpy,
      unit_added, unit_goods, unit_option, unit_domestic, unit_intl, unit_other,
      unit_cost_before, unit_cost_after, line_nos)
    values (
      v_target.product_code, sp->>'source_shipment_id', v_target.shipment_id, v_target.id, v_target.qty_in,
      coalesce((sp->>'total_jpy')::numeric, 0),
      v_add, v_ug, v_uo, v_ud, v_ui, v_ux,
      v_target.unit_cost, v_target.unit_cost + v_add, nullif(sp->>'line_nos', ''));

    v_supp := v_supp || jsonb_build_array(jsonb_build_object(
      'product_code', v_target.product_code,
      'source_shipment_id', sp->>'source_shipment_id',
      'target_shipment_id', v_target.shipment_id,
      'qty_in', v_target.qty_in,
      'unit_added', v_add,
      'unit_cost_before', v_target.unit_cost,
      'unit_cost_after', v_target.unit_cost + v_add,
      'status', 'added'));
  end loop;

  return jsonb_build_object(
    'ok', true,
    'mode', v_mode,
    'registered_lots', v_registered,
    'skipped_products', v_skipped,
    'revalued_opening_lots', v_revalued,
    'reconciled', v_results,
    'supplements', v_supp
  );
end;
$$;

-- 商品ごとに「その便より前でいちばん新しい便」（上乗せ先の候補）と、上乗せ済みかどうか
-- p = [{"product_code": "abc", "shipment_id": "P2026...-2147"}]
create or replace function public.cost_previous_lots(p jsonb)
returns table (
  product_code_lc    text,
  shipment_id        text,
  prev_shipment_id   text,
  prev_qty_in        integer,
  prev_unit_cost     numeric,
  supplement_applied boolean
)
language sql
stable
as $$
  with q as (
    select distinct lower(x->>'product_code') as lc, x->>'shipment_id' as sid
      from jsonb_array_elements(coalesce(p, '[]'::jsonb)) x
     where coalesce(x->>'product_code', '') <> '' and coalesce(x->>'shipment_id', '') <> ''
  )
  select q.lc, q.sid, t.shipment_id, t.qty_in, t.unit_cost,
         exists (select 1 from public.cost_lot_supplements s
                  where lower(s.product_code) = q.lc and s.source_shipment_id = q.sid)
         or coalesce(t.note, '') like '%' || q.sid || '%上乗せ%'
    from q
    left join lateral (
      select c.shipment_id, c.qty_in, c.unit_cost, c.note
        from public.cost_lots c
       where c.lot_type = 'shipment' and lower(c.product_code) = q.lc
         and c.shipment_id < q.sid and c.qty_in > 0
       order by c.shipment_id desc
       limit 1
    ) t on true;
$$;

-- 商品ごとに登録済みのいちばん新しい便（NEの原価を古い便の値で上書きしないための確認用）
create or replace function public.cost_latest_shipments(p_codes text[])
returns table(product_code_lc text, shipment_id text)
language sql
stable
as $$
  select lower(product_code), max(shipment_id)
    from public.cost_lots
   where lot_type = 'shipment'
     and lower(product_code) = any(select lower(c) from unnest(p_codes) c)
   group by lower(product_code);
$$;

-- ---------------------------------------------------------------------
-- 在庫金額アプリ用：NE在庫で照合だけ行う（入庫なし）
-- p = { "stock": [{product_code, stock_quantity, cost_price}], "seed_opening": true|false }
-- seed_opening=false のときは便が1つもない商品は何もしない
-- ---------------------------------------------------------------------
create or replace function public.cost_reconcile_stock(p jsonb)
returns jsonb
language plpgsql
as $$
declare
  x         jsonb;
  v_seed    boolean := coalesce((p->>'seed_opening')::boolean, false);
  v_results jsonb := '[]'::jsonb;
begin
  for x in select * from jsonb_array_elements(coalesce(p->'stock', '[]'::jsonb)) loop
    if not v_seed and not exists (
      select 1 from public.cost_lots where lower(product_code) = lower(x->>'product_code')
    ) then
      continue;
    end if;
    v_results := v_results || jsonb_build_array(public.cost__reconcile(
      x->>'product_code',
      nullif(x->>'stock_quantity', '')::numeric::integer,
      nullif(x->>'cost_price', '')::numeric,
      'sync',
      null,
      false));
  end loop;
  return jsonb_build_object('ok', true, 'reconciled', v_results);
end;
$$;

grant execute on function public.cost__reconcile(text, integer, numeric, text, text, boolean) to authenticated, service_role;
grant execute on function public.cost_latest_shipments(text[]) to authenticated, service_role;
grant execute on function public.cost_previous_lots(jsonb) to authenticated, service_role;
grant execute on function public.cost_register_receipt(jsonb) to authenticated, service_role;
grant execute on function public.cost_reconcile_stock(jsonb) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 商品ごとの在庫金額（便の残数 × 便の原価）
-- ---------------------------------------------------------------------
create or replace view public.cost_inventory_by_product
with (security_invoker = true) as
select
  max(product_code)                                          as product_code,
  lower(product_code)                                        as product_code_lc,
  sum(qty_remaining)::integer                                as qty,
  round(sum(qty_remaining * coalesce(unit_cost, 0)), 0)      as value_jpy,
  case when sum(qty_remaining) > 0
       then round(sum(qty_remaining * coalesce(unit_cost, 0)) / sum(qty_remaining), 2)
  end                                                        as avg_unit_cost,
  -- 最新の便＝配送依頼書の日付がいちばん新しい便（登録した順ではない）。NEに書く原価と同じ決め方
  (array_agg(unit_cost order by shipment_id desc, received_at desc, id desc)
     filter (where lot_type = 'shipment'))[1]               as latest_unit_cost,
  count(*) filter (where qty_remaining > 0)::integer         as open_lots,
  bool_or(needs_review and qty_remaining > 0)                as needs_review
from public.cost_lots
group by lower(product_code);

grant select on public.cost_inventory_by_product to authenticated, service_role;
