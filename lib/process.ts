import {
  buildProductDbUpdateRows,
  buildNeRows,
  buildNyukoRows,
  matchAndConsume,
} from "./matcher";
import { parseCostFiles } from "./costParser";
import type { ShipmentCostSource } from "./costTypes";
import { parsePackingFiles } from "./parser";
import { fetchProductHubRecords, fetchReceiveNotes, fetchRmRatios } from "./productHub";
import type {
  ExtractedRow,
  MasterRecord,
  OrderRecord,
  OtherPackingRow,
  ProcessResult,
  ProductHubSettings,
  RowCorrectionMap,
  SelectedFiles,
} from "./types";

function normalizeProductCode(value: string, fallback: string): string {
  const text = value.trim();
  return text || fallback;
}

function normalizeMmdd(value: string, fallback: string): string {
  const text = value.replace(/\D/g, "").slice(0, 4);
  return text.length === 4 ? text : fallback;
}

function normalizeQuantity(value: string, fallback: number): number {
  const number = Number(String(value).replace(/,/g, "").trim());
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.trunc(number);
}

function applyCorrections(
  extracted: ExtractedRow[],
  corrections: RowCorrectionMap,
  // normal：入庫する行 / supplement：「前の便の原価に上乗せ」にした行（入庫しない）
  pick: "normal" | "supplement" = "normal",
): ExtractedRow[] {
  return extracted.flatMap((row) => {
    const correction = corrections[row.rowId];
    const isSupplement = Boolean(correction?.addToPrevious) && !correction?.deleted;
    if (isSupplement !== (pick === "supplement")) return [];
    // 本体が届いていない可能性がある行は、手動で戻さない限り入庫しない（上乗せにした行はそのまま使う）
    if (!isSupplement && row.notArrivedReason && !correction?.restored) return [];
    if (!correction) return [row];
    if (correction.deleted) return [];

    const productCode = normalizeProductCode(
      correction.productCode ?? "",
      row.productCode,
    );
    const mmdd = normalizeMmdd(correction.mmdd ?? "", row.mmdd);
    const quantity = normalizeQuantity(correction.quantity ?? "", row.quantity);
    // 手動修正後も、出力数量は梱包数ではなく修正後の備考数量に揃える。
    const receivedQuantity = quantity;
    const key = `${mmdd}-${quantity}`;
    const quantityMismatch =
      row.packingQuantities.length > 0 &&
      !row.packingQuantities.includes(quantity);

    return [{
      ...row,
      productCode,
      productCodeLc: productCode.toLowerCase(),
      mmdd,
      quantity,
      receivedQuantity,
      key,
      quantityMismatch,
    }];
  });
}

function getOptionalCorrectionValue(
  value: string | undefined,
  fallback: string,
): string {
  return value === undefined ? fallback : value;
}

function applyOtherCorrections(
  rows: OtherPackingRow[],
  corrections: RowCorrectionMap,
): OtherPackingRow[] {
  return rows.flatMap((row) => {
    const correction = corrections[row.rowId];
    if (!correction) return [row];
    if (correction.deleted) return [];

    return [{
      ...row,
      category: getOptionalCorrectionValue(correction.category, row.category),
      itemName: getOptionalCorrectionValue(correction.itemName, row.itemName),
      note: getOptionalCorrectionValue(correction.note, row.note),
    }];
  });
}

async function buildProcessResultFromRows(
  sourceExtractedRows: ExtractedRow[],
  sourceOtherRows: OtherPackingRow[],
  productHubSettings: ProductHubSettings,
  corrections: RowCorrectionMap = {},
  manualRows: ExtractedRow[] = [],
  costData: { sources?: ShipmentCostSource[]; errors?: string[] } = {},
): Promise<ProcessResult> {
  const parsedAndManualRows = [...sourceExtractedRows, ...manualRows];
  const extracted = applyCorrections(parsedAndManualRows, corrections);
  const supplementRows = applyCorrections(parsedAndManualRows, corrections, "supplement");
  const otherRows = applyOtherCorrections(sourceOtherRows, corrections);
  const productCodes = [...new Set(extracted.map((row) => row.productCode))];
  const productRecords = await fetchProductHubRecords(
    productHubSettings,
    productCodes,
  );

  const orders: OrderRecord[] = productRecords.map((record) => ({
    productCode: record.productCode,
    productCodeLc: record.productCodeLc,
    productName: record.productName,
    orders: record.orders,
    rms: record.rms,
  }));

  const masters: MasterRecord[] = productRecords.map((record) => ({
    productCode: record.productCode,
    productCodeLc: record.productCodeLc,
    productName: record.productName,
    floor: record.floor,
    rackNumber: record.rackNumber,
    rackLevel: record.rackLevel,
    stickerColor: record.stickerColor,
  }));

  const matchResult = matchAndConsume(extracted, orders);
  const neRows = buildNeRows(matchResult);
  const productDbUpdateRows = buildProductDbUpdateRows(matchResult);
  // 入庫時メモ（発注のときに付けたメモ）。届いた発注の分だけ、入庫リストの備考に出す
  const receiveNotes = await fetchReceiveNotes(productHubSettings, productCodes);
  // 発注レシピの NE1:RM◯（画面の表示だけに使う。入庫数の計算には使わない）
  const rmRatios = await fetchRmRatios(productHubSettings, [
    ...productCodes,
    ...productRecords.map((record) => record.productCode),
  ]);
  const nyukoRows = buildNyukoRows(extracted, masters, receiveNotes);

  return {
    // FileオブジェクトはlocalStorageに保存できないため、復元後の再処理用に
    // 配送依頼書から抽出した元データをProcessResult内へ保持しておく。
    // sourceOtherRowsは画像dataUrlを含むため、localStorage容量を圧迫しないよう保存しない。
    sourceExtractedRows,
    extracted,
    supplementRows,
    otherRows,
    productHubRecords: productRecords,
    rmRatios,
    matchResult,
    neRows,
    productDbUpdateRows,
    nyukoRows,
    costSources: costData.sources,
    costSourceErrors: costData.errors,
  };
}

export async function runNyukoProcessFromRows(
  sourceExtractedRows: ExtractedRow[],
  sourceOtherRows: OtherPackingRow[],
  productHubSettings: ProductHubSettings,
  corrections: RowCorrectionMap = {},
  manualRows: ExtractedRow[] = [],
  costData: { sources?: ShipmentCostSource[]; errors?: string[] } = {},
): Promise<ProcessResult> {
  return buildProcessResultFromRows(
    sourceExtractedRows,
    sourceOtherRows,
    productHubSettings,
    corrections,
    manualRows,
    costData,
  );
}

export async function runNyukoProcess(
  files: SelectedFiles,
  productHubSettings: ProductHubSettings,
  corrections: RowCorrectionMap = {},
  manualRows: ExtractedRow[] = [],
): Promise<ProcessResult> {
  if (files.packingFiles.length === 0) {
    throw new Error("ラクマート配送依頼書 P~.xlsx を選択してください。");
  }

  const parsed = await parsePackingFiles(files.packingFiles);
  // 原価計算用の元データ（配送依頼書詳細シート）。読めなくても入庫処理は止めない。
  const cost = await parseCostFiles(files.packingFiles);
  return buildProcessResultFromRows(
    parsed.extracted,
    parsed.otherRows,
    productHubSettings,
    corrections,
    manualRows,
    cost,
  );
}
