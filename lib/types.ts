import type { ShipmentCostSource } from "./costTypes";

export type FileRole = "packing" | "unknown";

export type SelectedFiles = {
  packingFiles: File[];
};

export type ProductHubSettings = {
  apiUrl: string;
  apiKey: string;
  accessToken: string;
};

export type ExtractedRow = {
  rowId: string;
  productCode: string;
  productCodeLc: string;
  mmdd: string;
  quantity: number;
  receivedQuantity: number;
  key: string;
  sourceKey: string;
  packingQuantities: number[];
  quantityMismatch: boolean;
  sourceNote: string;
  sourceFile: string;
  /**
   * 本体が届いていない可能性があるため、既定で入庫から外す理由。
   * 付属品（ケース等）の行にしか出てこず、同じ行の別バリエーションには本体の行がある場合に付く。
   * 手動で「入庫に戻す」（RowCorrection.restored）と入庫対象になる。
   */
  notArrivedReason?: string;
};

export type PackingImage = {
  dataUrl: string;
  fileName: string;
  mimeType: string;
};

export type OtherPackingRow = {
  rowId: string;
  sourceFile: string;
  sourceRowNumber: number;
  sourceNote: string;
  productInfo: string;
  packingQuantity: number | null;
  image?: PackingImage;
  category: string;
  itemName: string;
  note: string;
};

export type PackingParseResult = {
  extracted: ExtractedRow[];
  otherRows: OtherPackingRow[];
};

export type ProductHubRecord = {
  productCode: string;
  productCodeLc: string;
  productName: string;
  floor: string;
  rackNumber: string;
  rackLevel: string;
  stickerColor: string;
  orders: (string | null)[];
  rms: (string | null)[];
};

export type OrderRecord = {
  productCode: string;
  productCodeLc: string;
  productName: string;
  orders: (string | null)[];
  rms: (string | null)[];
  raw?: Record<string, string | null>;
};

export type MasterRecord = {
  productCode: string;
  productCodeLc: string;
  productName: string;
  floor: string;
  rackNumber: string;
  rackLevel: string;
  stickerColor: string;
};

export type WarningType = "no_product" | "no_key" | "quantity_mismatch";

export type MatchWarning = {
  type: WarningType;
  productCode: string;
  rowId?: string;
  key?: string;
  deliveredKeys: string[];
  expectedQuantity?: number;
  packingQuantities?: number[];
  sourceFile?: string;
  currentOrders?: string[];
  message: string;
};

export type MatchedProduct = {
  productCode: string;
  productCodeLc: string;
  deliveredKeys: string[];
  incomingQuantity: number;
  remainingPairs: { order: string; rm: string | null }[];
};

export type MatchResult = {
  matched: MatchedProduct[];
  warnings: MatchWarning[];
};

export type NeUpdateRow = {
  syohin_code: string;
  zaiko_su: number;
  kataban: string;
  /** 便ごと原価（最新の便）。null/未指定ならNEの原価は変更しない */
  genka_tnk?: number | null;
};

export type ProductDbUpdateRow = {
  product_code: string;
  order_memo_1: string;
  rakumart_url_1: string;
  order_memo_2: string;
  rakumart_url_2: string;
  order_memo_3: string;
  rakumart_url_3: string;
  order_memo_4: string;
  rakumart_url_4: string;
  order_memo_5: string;
  rakumart_url_5: string;
};

export type NyukoListRow = {
  階数: string;
  "棚-段": string;
  シール: string;
  商品コード: string;
  商品名: string;
  入庫数: number;
  備考: string;
};

export type RowCorrection = {
  productCode?: string;
  mmdd?: string;
  quantity?: string;
  category?: string;
  itemName?: string;
  note?: string;
  deleted?: boolean;
  /** notArrivedReason で外された行を、手動で入庫に戻した */
  restored?: boolean;
  /**
   * 前の便の原価に上乗せする（本体は前の便で入庫済みで、袋・付属品だけがこの便で届いた行）。
   * この便では入庫せず、費用だけを前の便の原価に足す。
   */
  addToPrevious?: boolean;
};

export type RowCorrectionMap = Record<string, RowCorrection>;

/** 商品DBの発注レシピの明細1行：NEの1つに対してラクマートで何個か（NE1:RM◯） */
export type RmRatioLine = {
  /** NE1あたりのRM数 */
  rm: number;
  itemName: string;
  /** main：本体 / accessory：付属品 */
  role: "main" | "accessory";
  /** 規格（色・サイズなど）を「 / 」でつないだもの */
  spec: string;
};

export type ProcessResult = {
  /**
   * 再処理用の元データ。ブラウザのFileはlocalStorageへ保存できないため、
   * 復元後の「修正を反映して再処理」はこの元データから再計算する。
   * 古い保存データとの互換性のためoptional。
   */
  sourceExtractedRows?: ExtractedRow[];
  sourceOtherRows?: OtherPackingRow[];
  extracted: ExtractedRow[];
  /** 「前の便の原価に上乗せ」にした行。入庫（NE・オーダーの消し込み・入庫リスト）の対象外で、原価計算だけに使う */
  supplementRows?: ExtractedRow[];
  otherRows: OtherPackingRow[];
  productHubRecords: ProductHubRecord[];
  /**
   * 商品コード（小文字）→ 発注レシピの NE1:RM◯。レシピのない商品は入らない。
   * null：読み込みに失敗 / undefined：この項目ができる前に保存されたデータ
   */
  rmRatios?: Record<string, RmRatioLine[]> | null;
  matchResult: MatchResult;
  neRows: NeUpdateRow[];
  productDbUpdateRows: ProductDbUpdateRow[];
  nyukoRows: NyukoListRow[];
  /** 原価計算用：配送依頼書詳細シートから読んだ便ごとの元データ（古い保存データにはない） */
  costSources?: ShipmentCostSource[];
  costSourceErrors?: string[];
};

export const ORDER_MEMO_COLS = [
  "order_memo_1",
  "order_memo_2",
  "order_memo_3",
  "order_memo_4",
  "order_memo_5",
] as const;
export const RAKUMART_URL_COLS = [
  "rakumart_url_1",
  "rakumart_url_2",
  "rakumart_url_3",
  "rakumart_url_4",
  "rakumart_url_5",
] as const;

export const ORDER_COLS = [
  "オーダー1",
  "オーダー2",
  "オーダー3",
  "オーダー4",
  "オーダー5",
] as const;
export const RM_COLS = ["RM1", "RM2", "RM3", "RM4", "RM5"] as const;
