// 原価計算（便ごとの原価・先入先出）で使う型。

export type CostToken = {
  productCode: string;
  productCodeLc: string;
  mmdd: string;
  quantity: number;
  /** parser.ts の ExtractedRow.rowId と同じ形式（修正後の行を引くためのキー） */
  rowId: string;
};

export type CostLineBox = { boxNo: number; qty: number };

export type CostLine = {
  /** 配送依頼書NO（シート内の行番号） */
  lineNo: number;
  orderNo: string;
  itemNo: string;
  productInfo: string;
  purchaseQty: number;
  shipQty: number;
  unitPriceCny: number;
  domesticCny: number;
  optionCny: number;
  note: string;
  tokens: CostToken[];
  boxes: CostLineBox[];
};

export type CostBox = { boxNo: number; chargeableKg: number };

/** 配送依頼書1ファイル（=1便）から読み取った原価計算の元データ */
export type ShipmentCostSource = {
  shipmentId: string;
  sourceFile: string;
  rate: number;
  intlFreightJpy: number;
  agencyFeeJpy: number;
  otherFeeJpy: number;
  boxes: CostBox[];
  lines: CostLine[];
  parseWarnings: string[];
};

export type MaterialAllocation = { productCode: string; qtyPerUnit: number };

/** 商品コードのない行（共有資材）の割当ルール。注文番号+商品番号で保存する */
export type MaterialRule = {
  orderNo: string;
  itemNo: string;
  allocations: MaterialAllocation[];
  ignore: boolean;
  note?: string;
};

export type CostRules = {
  /** 1行に複数コードがある行で使う「1単位あたりの個数（入数）」。キーは商品コード小文字 */
  unitRules: Record<string, number>;
  /** キーは materialRuleKey(orderNo, itemNo) */
  materialRules: Record<string, MaterialRule>;
};

export type CostBreakdown = {
  goods: number;
  option: number;
  domestic: number;
  intl: number;
  other: number;
};

export type CostIssueKind =
  | "missing_unit_rule"
  | "unit_mismatch"
  | "unassigned_material"
  | "material_mismatch"
  | "material_no_target"
  | "deleted_line"
  | "no_units"
  | "no_cost_data"
  | "intl_fallback"
  | "quantity_mismatch"
  | "parse";

export type CostIssue = {
  level: "error" | "warning";
  kind: CostIssueKind;
  shipmentId: string;
  message: string;
  productCodes: string[];
  line?: CostLine;
  /** 共有資材の候補（同じ便の備考で注文番号が言及されているコード） */
  suggestedCodes?: string[];
  /** 共有資材の割当先候補（同じ便で入庫するコード） */
  candidateCodes?: string[];
  amountJpy?: number;
  /** 1行に複数コードがある行：コード → この便の入庫数 */
  codeUnits?: Record<string, number>;
  /** 梱包数とオーダー数が違う商品の一覧 */
  items?: Array<{
    productCode: string;
    key: string;
    packingQuantities: number[];
    /** 購入数より出荷数が少ない行がある（分納の可能性が高い） */
    partial: boolean;
    shipmentIds: string[];
  }>;
};

export type CodeCost = {
  shipmentId: string;
  sourceFile: string;
  productCode: string;
  productCodeLc: string;
  units: number;
  total: CostBreakdown;
  totalJpy: number;
  unitCost: number;
  unitBreakdown: CostBreakdown;
  status: "ok" | "warning" | "error";
  messages: string[];
  /** この便でこのコードの入庫数に数えた行（「前の便の原価に上乗せ」に切り替えるときに使う） */
  rowIds: string[];
};

/**
 * 前の便の原価への上乗せ。本体は前の便で入庫済みで、袋・付属品だけがこの便で届いた行の費用。
 * この便では入庫せず（NEの在庫・オーダーの消し込み・便の登録の対象外）、費用だけを前の便の原価に足す。
 */
export type CostSupplement = {
  /** 費用が載っている便（袋・付属品が届いた便） */
  shipmentId: string;
  sourceFile: string;
  productCode: string;
  productCodeLc: string;
  total: CostBreakdown;
  totalJpy: number;
  /** 配送依頼書の行番号 */
  lineNos: number[];
  rowIds: string[];
};

/** 上乗せ先の候補：その商品の、その便より前でいちばん新しい便 */
export type PreviousLot = {
  prevShipmentId: string | null;
  prevQtyIn: number | null;
  prevUnitCost: number | null;
  /** この便からの上乗せがすでに登録済み */
  supplementApplied: boolean;
};

export type ShipmentCostSummary = {
  shipmentId: string;
  sourceFile: string;
  rate: number;
  goodsCny: number;
  domesticCny: number;
  optionCny: number;
  intlFreightJpy: number;
  otherFeeJpy: number;
  chargeableKg: number;
  intlMethod: "box" | "value";
  totalJpy: number;
  allocatedJpy: number;
  ignoredJpy: number;
  unallocatedJpy: number;
};

export type NeGenkaRow = {
  productCode: string;
  shipmentId: string;
  unitCost: number;
  genkaTnk: number;
};

export type CostResult = {
  shipments: ShipmentCostSummary[];
  codes: CodeCost[];
  issues: CostIssue[];
  neGenka: NeGenkaRow[];
  supplements: CostSupplement[];
};

/** NEのフリー在庫ではなく「在庫数」と原価。reflect-nyuko がアップロード直前に取得して返す */
export type NeStockBefore = {
  product_code: string;
  stock_quantity: number | null;
  cost_price: number | null;
  found: boolean;
};
