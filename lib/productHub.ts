import type { ProductDbUpdateRow, ProductHubRecord, ProductHubSettings } from './types'

type ProductHubApiRow = {
  product_code?: unknown
  product_name?: unknown
  shipping_name?: unknown
  floor?: unknown
  rack_number?: unknown
  rack_level?: unknown
  sticker_color?: unknown
  sticker_color_1?: unknown
  sticker_color_2?: unknown
  sticker_color_3?: unknown
  order_memo_1?: unknown
  order_1?: unknown
  rakumart_url_1?: unknown
  rm_1?: unknown
  order_memo_2?: unknown
  order_2?: unknown
  rakumart_url_2?: unknown
  rm_2?: unknown
  order_memo_3?: unknown
  order_3?: unknown
  rakumart_url_3?: unknown
  rm_3?: unknown
  order_memo_4?: unknown
  order_4?: unknown
  rakumart_url_4?: unknown
  rm_4?: unknown
  order_memo_5?: unknown
  order_5?: unknown
  rakumart_url_5?: unknown
  rm_5?: unknown
}

const REQUEST_CHUNK_SIZE = 50
const PRODUCTS_TABLE_NAME = 'products'
const SELECT_COLUMNS = [
  'product_code',
  'product_name',
  'floor',
  'rack_number',
  'rack_level',
  'sticker_color_1',
  'sticker_color_2',
  'sticker_color_3',
  'order_memo_1',
  'rakumart_url_1',
  'order_memo_2',
  'rakumart_url_2',
  'order_memo_3',
  'rakumart_url_3',
  'order_memo_4',
  'rakumart_url_4',
  'order_memo_5',
  'rakumart_url_5',
].join(',')

function normalizeCell(value: unknown): string | null {
  const text = String(value ?? '').trim()
  if (!text || text === '■' || text === 'nan' || text === 'None') return null
  return text
}

// 商品DBの「シール1〜3」（sticker_color_1〜3）を、入庫リストのシール列用に「/」でつなぐ。
// 空・「-」は無視する。旧カラム sticker_color は更新されていないため参照しない。
function buildStickerColor(row: ProductHubApiRow): string {
  return [row.sticker_color_1, row.sticker_color_2, row.sticker_color_3]
    .map(normalizeCell)
    .filter((value): value is string => Boolean(value) && !/^[-－ー‐]+$/.test(value as string))
    .join('/')
}

function normalizeSupabaseUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  if (!trimmed) return ''

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('Supabase URLの形式が正しくありません。')
  }

  if (!url.protocol.startsWith('http')) {
    throw new Error('Supabase URLは https:// から始まるURLを入力してください。')
  }

  const path = url.pathname.replace(/\/+$/, '')
  if (path.endsWith(`/rest/v1/${PRODUCTS_TABLE_NAME}`)) {
    return `${url.origin}${path}`
  }
  if (path.endsWith('/rest/v1')) {
    return `${url.origin}${path}/${PRODUCTS_TABLE_NAME}`
  }

  return `${url.origin}/rest/v1/${PRODUCTS_TABLE_NAME}`
}

function escapePostgrestInValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function escapePostgrestEqValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/,/g, '\\,')
}

function toRecord(row: ProductHubApiRow): ProductHubRecord | null {
  const productCode = normalizeCell(row.product_code) ?? ''
  if (!productCode) return null

  return {
    productCode,
    productCodeLc: productCode.toLowerCase(),
    productName: normalizeCell(row.product_name) ?? normalizeCell(row.shipping_name) ?? '',
    floor: normalizeCell(row.floor) ?? '',
    rackNumber: normalizeCell(row.rack_number) ?? '',
    rackLevel: normalizeCell(row.rack_level) ?? '',
    stickerColor: buildStickerColor(row),
    orders: [
      row.order_memo_1 ?? row.order_1,
      row.order_memo_2 ?? row.order_2,
      row.order_memo_3 ?? row.order_3,
      row.order_memo_4 ?? row.order_4,
      row.order_memo_5 ?? row.order_5,
    ].map(normalizeCell),
    rms: [
      row.rakumart_url_1 ?? row.rm_1,
      row.rakumart_url_2 ?? row.rm_2,
      row.rakumart_url_3 ?? row.rm_3,
      row.rakumart_url_4 ?? row.rm_4,
      row.rakumart_url_5 ?? row.rm_5,
    ].map(normalizeCell),
  }
}

function chunkCodes(codes: string[]): string[][] {
  const chunks: string[][] = []
  for (let i = 0; i < codes.length; i += REQUEST_CHUNK_SIZE) {
    chunks.push(codes.slice(i, i + REQUEST_CHUNK_SIZE))
  }
  return chunks
}

function parseErrorMessage(responseText: string): string {
  try {
    const parsed = JSON.parse(responseText) as {
      error?: string
      message?: string
      details?: string
      hint?: string
    }
    return [parsed.error, parsed.message, parsed.details, parsed.hint]
      .filter(Boolean)
      .join(' / ') || responseText
  } catch {
    return responseText
  }
}

export async function fetchProductHubRecords(settings: ProductHubSettings, productCodes: string[]): Promise<ProductHubRecord[]> {
  const apiKey = settings.apiKey.trim()
  const accessToken = settings.accessToken.trim()

  if (!settings.apiUrl.trim()) {
    throw new Error('Supabase URLが設定されていません。NEXT_PUBLIC_SUPABASE_URLを確認してください。')
  }
  if (!apiKey) {
    throw new Error('Supabase anon keyが設定されていません。NEXT_PUBLIC_SUPABASE_ANON_KEYを確認してください。')
  }
  if (!accessToken) {
    throw new Error('Supabase Authにログインしてから実行してください。')
  }

  const endpoint = normalizeSupabaseUrl(settings.apiUrl)
  const uniqueCodes = [
    ...new Set(
      productCodes
        .flatMap((code) => {
          const trimmed = code.trim()
          return trimmed ? [trimmed, trimmed.toLowerCase()] : []
        })
        .filter(Boolean),
    ),
  ]
  if (uniqueCodes.length === 0) return []

  const records: ProductHubRecord[] = []

  for (const chunk of chunkCodes(uniqueCodes)) {
    const url = new URL(endpoint)
    url.searchParams.set('select', SELECT_COLUMNS)
    url.searchParams.set(
      'product_code',
      `in.(${chunk.map(escapePostgrestInValue).join(',')})`,
    )

    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    })

    const responseText = await response.text()

    if (!response.ok) {
      const message = parseErrorMessage(responseText)
      throw new Error(`Supabase productsの取得に失敗しました（${response.status}）: ${message}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(responseText)
    } catch {
      throw new Error('Supabase productsのレスポンスをJSONとして読み取れませんでした。')
    }

    if (!Array.isArray(parsed)) {
      throw new Error('Supabase productsのレスポンス形式が不正です。配列JSONを返す必要があります。')
    }

    for (const row of parsed) {
      const record = toRecord(row as ProductHubApiRow)
      if (record) records.push(record)
    }
  }

  const deduped = new Map<string, ProductHubRecord>()
  for (const record of records) {
    if (!deduped.has(record.productCodeLc)) deduped.set(record.productCodeLc, record)
  }

  return [...deduped.values()]
}


function productDbUpdatePayload(row: ProductDbUpdateRow): Record<string, string | null> {
  return {
    order_memo_1: row.order_memo_1 || null,
    rakumart_url_1: row.rakumart_url_1 || null,
    order_memo_2: row.order_memo_2 || null,
    rakumart_url_2: row.rakumart_url_2 || null,
    order_memo_3: row.order_memo_3 || null,
    rakumart_url_3: row.rakumart_url_3 || null,
    order_memo_4: row.order_memo_4 || null,
    rakumart_url_4: row.rakumart_url_4 || null,
    order_memo_5: row.order_memo_5 || null,
    rakumart_url_5: row.rakumart_url_5 || null,
  }
}

export async function updateProductHubOrders(
  settings: ProductHubSettings,
  rows: ProductDbUpdateRow[],
): Promise<void> {
  const apiKey = settings.apiKey.trim()
  const accessToken = settings.accessToken.trim()

  if (!settings.apiUrl.trim()) {
    throw new Error('Supabase URLが設定されていません。NEXT_PUBLIC_SUPABASE_URLを確認してください。')
  }
  if (!apiKey) {
    throw new Error('Supabase anon keyが設定されていません。NEXT_PUBLIC_SUPABASE_ANON_KEYを確認してください。')
  }
  if (!accessToken) {
    throw new Error('Supabase Authにログインしてから実行してください。')
  }
  if (rows.length === 0) return

  const endpoint = normalizeSupabaseUrl(settings.apiUrl)

  for (const row of rows) {
    const productCode = row.product_code.trim()
    if (!productCode) continue

    const url = new URL(endpoint)
    url.searchParams.set('product_code', `eq.${escapePostgrestEqValue(productCode)}`)
    url.searchParams.set('select', 'product_code')

    const response = await fetch(url.toString(), {
      method: 'PATCH',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(productDbUpdatePayload(row)),
    })

    const responseText = await response.text()
    if (!response.ok) {
      const message = parseErrorMessage(responseText)
      throw new Error(`${productCode} の商品DB更新に失敗しました（${response.status}）: ${message}`)
    }

    let updatedRows: unknown
    try {
      updatedRows = responseText ? JSON.parse(responseText) : []
    } catch {
      throw new Error(`${productCode} の商品DB更新結果をJSONとして読み取れませんでした。`)
    }

    if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      throw new Error(
        `${productCode} の商品DB更新対象が0件でした。商品コードの一致条件、またはSupabaseのRLS UPDATE/SELECTポリシーを確認してください。`,
      )
    }
  }
}



// 入庫時メモ：発注のとき（OrderBoard）に付けたメモ。届いた発注（商品コード＋MMDD-数量）のメモを入庫リストの備考に出す。
export type ReceiveNote = { orderKey: string; note: string }

/**
 * 商品コード（小文字）→ その商品の発注ごとのメモ。
 * 表（order_receive_notes）がまだない・読めないときは空で返す（入庫処理は止めない）。
 */
export async function fetchReceiveNotes(settings: ProductHubSettings, productCodes: string[]): Promise<Map<string, ReceiveNote[]>> {
  const notes = new Map<string, ReceiveNote[]>()
  const apiKey = settings.apiKey.trim()
  const accessToken = settings.accessToken.trim()
  if (!settings.apiUrl.trim() || !apiKey || !accessToken) return notes

  const codes = [...new Set(productCodes.map((code) => code.trim().toLowerCase()).filter(Boolean))]
  if (codes.length === 0) return notes

  try {
    const endpoint = normalizeSupabaseUrl(settings.apiUrl).replace(new RegExp(`/${PRODUCTS_TABLE_NAME}$`), '/order_receive_notes')
    for (const chunk of chunkCodes(codes)) {
      const url = new URL(endpoint)
      url.searchParams.set('select', 'product_code,order_key,note')
      url.searchParams.set('product_code', `in.(${chunk.map(escapePostgrestInValue).join(',')})`)
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: { apikey: apiKey, Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      })
      if (!response.ok) return notes
      const rows = (await response.json()) as Array<{ product_code?: unknown; order_key?: unknown; note?: unknown }>
      for (const row of rows ?? []) {
        const code = String(row.product_code ?? '').trim().toLowerCase()
        const orderKey = String(row.order_key ?? '').trim()
        const note = String(row.note ?? '').trim()
        if (!code || !orderKey || !note) continue
        const list = notes.get(code) ?? []
        list.push({ orderKey, note })
        notes.set(code, list)
      }
    }
  } catch {
    // メモが読めなくても入庫処理は進める
  }
  return notes
}
