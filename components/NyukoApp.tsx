"use client";

import {
  ChangeEvent,
  DragEvent,
  FormEvent,
  KeyboardEvent,
  ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { saveAs } from "file-saver";
import CostPanel, { type CostRegistrationState } from "@/components/CostPanel";
import { computeCosts } from "@/lib/costing";
import type { PreviousLot } from "@/lib/costTypes";
import {
  buildCostRegistrationPayload,
  fetchCostRules,
  registerCostReceipt,
  saveMaterialRule,
  saveUnitRule,
  filterGenkaByLatest,
  fetchPreviousLots,
} from "@/lib/costStore";
import type { CostRules, MaterialRule, NeStockBefore } from "@/lib/costTypes";
import { detectFileRole } from "@/lib/fileRoles";
import { makeNyukoXlsxBlob, makeZipBlob } from "@/lib/formatter";
import {
  getNeSyncWorkerConfigError,
  NeReauthRequiredError,
  testNextEngineConnection,
  updateNextEngineByApi,
  fetchNeStockCost,
  updateNeGenkaOnly,
} from "@/lib/neSyncWorker";
import { runNyukoProcess, runNyukoProcessFromRows } from "@/lib/process";
import { updateProductHubOrders } from "@/lib/productHub";
import {
  clearWorkStateRaw,
  loadWorkStateRaw,
  saveWorkStateRaw,
} from "@/lib/workStateStore";
import {
  embeddedSupabaseAnonKey,
  embeddedSupabaseUrl,
  getSupabaseConfigError,
  NYUKO_AUTH_STORAGE_KEY,
  supabase,
} from "@/lib/supabaseClient";
import type {
  ExtractedRow,
  MatchWarning,
  OtherPackingRow,
  ProcessResult,
  ProductHubRecord,
  ProductHubSettings,
  RowCorrection,
  RowCorrectionMap,
  SelectedFiles,
} from "@/lib/types";

type PreviewTab = "extracted" | "other" | "ne" | "productDb" | "nyuko";
type ReflectStatus =
  | "pending"
  | "exported"
  | "updating"
  | "done"
  | "error"
  | "skipped";
type ReflectStatusMap = {
  ne: ReflectStatus;
  productDb: ReflectStatus;
  nyuko: ReflectStatus;
};
type UiTheme = "light" | "dark";
type NeConnectionStatus =
  | "idle"
  | "checking"
  | "connected"
  | "reauth"
  | "worker-error"
  | "error"
  | "not-configured";

type NeConnectionState = {
  status: NeConnectionStatus;
  message: string;
  checkedAt: string | null;
  reauthUrl: string | null;
  companyName: string | null;
  accessTokenEndDate: string | null;
  refreshTokenEndDate: string | null;
};

type SecretQuestionResponse = {
  ok?: boolean;
  question?: string;
  displayName?: string;
  error?: string;
};

type SecretLoginResponse = {
  ok?: boolean;
  email?: string;
  user?: {
    id?: string;
    email?: string;
  };
  session?: {
    access_token?: string;
    refresh_token?: string;
  };
  error?: string;
};

const UI_THEME_STORAGE_KEY = "nyuko-ikkatsu-ui-theme";
const WORK_STATE_STORAGE_KEY = "nyuko-ikkatsu-work-state-v1";

type SavedWorkState = {
  version: 1;
  savedAt: string;
  result: ProcessResult;
  manualRows: ExtractedRow[];
  corrections: RowCorrectionMap;
  activeTab: PreviewTab;
  reflectStatus: ReflectStatusMap;
  reflectError: string | null;
  neReauthUrl: string | null;
  /** 原価：NE更新時に固定した便の登録内容と状態（古い保存データにはない） */
  costRegistration?: CostRegistrationState | null;
  /** 過去の便を原価だけ登録するモード */
  costOnlyMode?: boolean;
};

const emptyCostRules: CostRules = { unitRules: {}, materialRules: {} };

function normalizeCostRegistration(value: unknown): CostRegistrationState | null {
  if (!value || typeof value !== "object") return null;
  const state = value as CostRegistrationState;
  if (!state.payload || !Array.isArray(state.payload.lots)) return null;
  if (state.status === "updating") {
    // 登録中に画面を閉じた場合。登録は二重にならないので再試行できる。
    return { ...state, status: "error", message: "登録中に中断されました。「再試行」を選択してください。" };
  }
  return state;
}

function getInitialUiTheme(): UiTheme {
  if (typeof window === "undefined") return "light";
  return window.localStorage.getItem(UI_THEME_STORAGE_KEY) === "dark"
    ? "dark"
    : "light";
}

const initialReflectStatus: ReflectStatusMap = {
  ne: "pending",
  productDb: "pending",
  nyuko: "pending",
};

function buildInitialReflectStatus(result: ProcessResult): ReflectStatusMap {
  return {
    productDb: result.productDbUpdateRows.length === 0 ? "done" : "pending",
    ne: result.neRows.length === 0 ? "done" : "pending",
    nyuko: "pending",
  };
}

function normalizeReflectStatus(status: unknown): ReflectStatus {
  if (
    status === "pending" ||
    status === "exported" ||
    status === "updating" ||
    status === "done" ||
    status === "error" ||
    status === "skipped"
  ) {
    return status;
  }
  return "pending";
}

function normalizePreviewTab(tab: unknown): PreviewTab {
  if (
    tab === "extracted" ||
    tab === "other" ||
    tab === "ne" ||
    tab === "productDb" ||
    tab === "nyuko"
  ) {
    return tab;
  }
  return "extracted";
}

async function readSavedWorkState(): Promise<SavedWorkState | null> {
  if (typeof window === "undefined") return null;

  try {
    const raw = await loadWorkStateRaw(WORK_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedWorkState>;
    if (parsed.version !== 1 || !parsed.result) return null;

    return {
      version: 1,
      savedAt:
        typeof parsed.savedAt === "string"
          ? parsed.savedAt
          : new Date().toISOString(),
      result: parsed.result as ProcessResult,
      manualRows: Array.isArray(parsed.manualRows)
        ? (parsed.manualRows as ExtractedRow[])
        : [],
      corrections: (parsed.corrections ?? {}) as RowCorrectionMap,
      activeTab: normalizePreviewTab(parsed.activeTab),
      reflectStatus: {
        productDb: normalizeReflectStatus(parsed.reflectStatus?.productDb),
        ne: normalizeReflectStatus(parsed.reflectStatus?.ne),
        nyuko: normalizeReflectStatus(parsed.reflectStatus?.nyuko),
      },
      reflectError:
        typeof parsed.reflectError === "string" ? parsed.reflectError : null,
      neReauthUrl:
        typeof parsed.neReauthUrl === "string" ? parsed.neReauthUrl : null,
      costRegistration: normalizeCostRegistration(parsed.costRegistration),
      costOnlyMode: parsed.costOnlyMode === true,
    };
  } catch (err) {
    console.warn("Saved work state restore failed:", err);
    return null;
  }
}

async function saveWorkState(state: SavedWorkState): Promise<boolean> {
  if (typeof window === "undefined") return false;

  let raw: string;
  try {
    raw = JSON.stringify(state);
  } catch (err) {
    console.warn("Saved work state serialize failed:", err);
    return false;
  }
  return saveWorkStateRaw(WORK_STATE_STORAGE_KEY, raw);
}

function clearSavedWorkState() {
  void clearWorkStateRaw(WORK_STATE_STORAGE_KEY);
}

const WORK_STATE_SAVE_FAILED_NOTICE =
  "作業状態を保存できませんでした。処理結果およびNE・商品DBへの更新には影響ありませんが、ページを再読み込みした場合、現在の作業内容は復元されません。";

function formatSavedAt(savedAt: string) {
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return savedAt;
  return date.toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getReplaySourceExtractedRows(
  currentResult: ProcessResult,
  currentManualRows: ExtractedRow[],
): ExtractedRow[] {
  if (Array.isArray(currentResult.sourceExtractedRows)) {
    return currentResult.sourceExtractedRows;
  }

  // v1保存済みデータには元ファイルのFileオブジェクトが残らない。
  // 旧データ互換として、現在の抽出結果から手入力行を除いたものを
  // 再処理用の元データとして使う。
  const manualRowIds = new Set(currentManualRows.map((row) => row.rowId));
  return currentResult.extracted.filter(
    (row) => !manualRowIds.has(row.rowId) && !row.rowId.startsWith("manual__"),
  );
}

function getReplaySourceOtherRows(currentResult: ProcessResult): OtherPackingRow[] {
  if (Array.isArray(currentResult.sourceOtherRows)) {
    return currentResult.sourceOtherRows;
  }
  return currentResult.otherRows;
}

const assetBasePath =
  process.env.NODE_ENV === "production" ? "/nyuko-ikkatsu" : "";
const AUTH_API_BASE_URL = String(
  process.env.NEXT_PUBLIC_AUTH_API_BASE_URL ?? "",
).replace(/\/+$/, "");
const emptyFiles: SelectedFiles = {
  packingFiles: [],
};

function buildProductHubSettings(accessToken = ""): ProductHubSettings {
  return {
    apiUrl: embeddedSupabaseUrl,
    apiKey: embeddedSupabaseAnonKey,
    accessToken,
  };
}

function clearNyukoSupabaseAuthStorage() {
  if (typeof window === "undefined") return;

  // 商品DBと同じSupabaseプロジェクトを使っていても、
  // 入庫一括専用のstorageKeyだけを消す。
  // sb-xxxxx-auth-token などの共通キーは商品DB側のログインに使われる可能性があるため触らない。
  for (const storage of [window.localStorage, window.sessionStorage]) {
    storage.removeItem(NYUKO_AUTH_STORAGE_KEY);
  }
}

function formatFileSize(file: File) {
  if (file.size < 1024) return `${file.size} B`;
  if (file.size < 1024 * 1024) return `${(file.size / 1024).toFixed(1)} KB`;
  return `${(file.size / 1024 / 1024).toFixed(1)} MB`;
}

function mergeFiles(
  current: SelectedFiles,
  incomingFiles: File[],
): SelectedFiles {
  const next: SelectedFiles = {
    packingFiles: [...current.packingFiles],
  };

  for (const file of incomingFiles) {
    const role = detectFileRole(file);
    if (role === "packing") {
      const duplicated = next.packingFiles.some(
        (currentFile) =>
          currentFile.name === file.name && currentFile.size === file.size,
      );
      if (!duplicated) next.packingFiles.push(file);
    }
  }

  return next;
}

function formatNeCheckedAt(value: string | null) {
  if (!value) return "未確認";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatNeTokenDate(value: string | null) {
  if (!value) return "取得できませんでした";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function neConnectionLabel(status: NeConnectionStatus) {
  if (status === "checking") return "確認中";
  if (status === "connected") return "接続済み";
  if (status === "reauth") return "要再認証";
  if (status === "worker-error") return "接続エラー";
  if (status === "not-configured") return "未設定";
  if (status === "error") return "エラー";
  return "未確認";
}

function NeConnectionPanel({
  state,
  isTesting,
  onTest,
}: {
  state: NeConnectionState;
  isTesting: boolean;
  onTest: () => void;
}) {
  const isConnected = state.status === "connected";
  const isWarn = state.status === "reauth" || state.status === "not-configured";
  const isNeutral = state.status === "idle" || state.status === "checking";
  const workerLabel =
    state.status === "worker-error"
      ? "接続失敗"
      : state.status === "not-configured"
        ? "URL未設定"
        : state.status === "checking"
          ? "確認中"
          : state.status === "idle"
            ? "未確認"
            : "接続可能";
  const workerTone =
    state.status === "worker-error" || state.status === "not-configured"
      ? "is-warn"
      : state.status === "idle" || state.status === "checking"
        ? ""
        : "is-good";

  return (
    <div className="product-hub-settings ne-connection-panel" role="region" aria-label="NE接続状況">
      <div className="product-hub-settings-head">
        <div>
          <p className="eyebrow">NEXT ENGINE</p>
          <h2>NE接続状況</h2>
          <p>Workerへの接続とNE API認証を実通信で確認します。</p>
        </div>
        <span
          className={`status-badge ${
            isConnected
              ? "status-badge--good"
              : isWarn
                ? "status-badge--warn"
                : isNeutral
                  ? "status-badge--neutral"
                  : "status-badge--danger"
          }`}
        >
          {neConnectionLabel(state.status)}
        </span>
      </div>

      <div className="product-hub-status-grid ne-connection-status-grid">
        <div
          className={`product-hub-status-item ${workerTone}`}
        >
          <span>NE Worker</span>
          <strong>{workerLabel}</strong>
        </div>
        <div
          className={`product-hub-status-item ${
            isConnected ? "is-good" : "is-warn"
          }`}
        >
          <span>NE API</span>
          <strong>{neConnectionLabel(state.status)}</strong>
        </div>
        <div className="product-hub-status-item">
          <span>最終確認</span>
          <strong>{formatNeCheckedAt(state.checkedAt)}</strong>
        </div>
      </div>

      <div className="ne-connection-detail">
        <p>{state.message}</p>
        {state.companyName && (
          <p>
            <span>接続先</span>
            <strong>{state.companyName}</strong>
          </p>
        )}
        {state.accessTokenEndDate && (
          <p>
            <span>Access Token期限</span>
            <strong>{formatNeTokenDate(state.accessTokenEndDate)}</strong>
          </p>
        )}
        {state.refreshTokenEndDate && (
          <p>
            <span>Refresh Token期限</span>
            <strong>{formatNeTokenDate(state.refreshTokenEndDate)}</strong>
          </p>
        )}
      </div>

      <div className="ne-connection-actions">
        <button
          className="secondary-button"
          type="button"
          onClick={onTest}
          disabled={isTesting}
        >
          {isTesting ? "接続テスト中…" : "接続テスト"}
        </button>
        {state.reauthUrl && (
          <a
            className="reflect-link-button"
            href={state.reauthUrl}
            target="_blank"
            rel="noreferrer"
          >
            NEを再認証
          </a>
        )}
      </div>
    </div>
  );
}

function ProductHubSettingsPanel({
  settings,
  userEmail,
}: {
  settings: ProductHubSettings;
  userEmail: string;
}) {
  const hasUrl = Boolean(settings.apiUrl.trim());
  const hasAnonKey = Boolean(settings.apiKey.trim());
  const hasAccessToken = Boolean(settings.accessToken.trim());
  const isReady = hasUrl && hasAnonKey && hasAccessToken;

  return (
    <div
      className="product-hub-settings"
      role="region"
      aria-label="商品DB連携設定"
    >
      <div className="product-hub-settings-head">
        <div>
          <p className="eyebrow">PRODUCT DB</p>
          <h2>商品DB連携</h2>
          <p>
            Supabase Authでログイン中のアカウントを使って products
            を取得・更新します。
          </p>
        </div>
        <span
          className={`status-badge ${isReady ? "status-badge--good" : "status-badge--warn"}`}
        >
          {isReady ? "接続済み" : "未接続"}
        </span>
      </div>

      <div className="product-hub-status-grid">
        <div
          className={`product-hub-status-item ${hasUrl ? "is-good" : "is-warn"}`}
        >
          <span>Supabase URL</span>
          <strong>{hasUrl ? "埋め込み済み" : "未設定"}</strong>
        </div>
        <div
          className={`product-hub-status-item ${hasAnonKey ? "is-good" : "is-warn"}`}
        >
          <span>ANON KEY</span>
          <strong>{hasAnonKey ? "埋め込み済み" : "未設定"}</strong>
        </div>
        <div
          className={`product-hub-status-item ${hasAccessToken ? "is-good" : "is-warn"}`}
        >
          <span>ログイン</span>
          <strong>
            {hasAccessToken ? userEmail || "ログイン済み" : "未ログイン"}
          </strong>
        </div>
      </div>

      <p className="settings-note settings-note--compact">
        URLとanon
        keyはビルド時の環境変数から読み込みます。ブラウザ上での手入力は不要です。
      </p>
    </div>
  );
}

function AuthShell({ children }: { children: ReactNode }) {
  return (
    <main className="auth-shell">
      <section className="auth-card auth-card--simple">
        <div className="auth-brand auth-brand--simple">
          <img src={`${assetBasePath}/symbol.png`} alt="入庫一括" />
        </div>
        {children}
      </section>
    </main>
  );
}

function LoginPanel() {
  const [answer, setAnswer] = useState("");
  const [question, setQuestion] = useState("秘密の質問");
  const [displayName, setDisplayName] = useState("秘密の質問ログイン");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;

    async function fetchQuestion() {
      if (!AUTH_API_BASE_URL) return;

      try {
        const response = await fetch(`${AUTH_API_BASE_URL}/api/auth/question`, {
          method: "GET",
          cache: "no-store",
        });
        const payload = (await response
          .json()
          .catch(() => ({}))) as SecretQuestionResponse;
        if (!isMounted) return;
        if (response.ok && payload.ok) {
          setQuestion(payload.question || "秘密の質問");
          setDisplayName(payload.displayName || "秘密の質問ログイン");
        }
      } catch {
        if (isMounted) setQuestion("秘密の質問");
      }
    }

    fetchQuestion();

    return () => {
      isMounted = false;
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginError(null);

    if (!supabase) {
      setLoginError("Supabase設定が未設定です。");
      return;
    }
    if (!AUTH_API_BASE_URL) {
      setLoginError(
        "ログインAPIが未設定です。NEXT_PUBLIC_AUTH_API_BASE_URLを設定してください。",
      );
      return;
    }
    if (!answer.trim()) {
      setLoginError("回答を入力してください。");
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await fetch(`${AUTH_API_BASE_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: answer.trim() }),
      });
      const payload = (await response
        .json()
        .catch(() => ({}))) as SecretLoginResponse;

      if (
        !response.ok ||
        !payload.ok ||
        !payload.session?.access_token ||
        !payload.session.refresh_token
      ) {
        throw new Error(payload.error || "ログインに失敗しました。");
      }

      const { error } = await supabase.auth.setSession({
        access_token: payload.session.access_token,
        refresh_token: payload.session.refresh_token,
      });
      if (error) throw error;
      setAnswer("");
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "ログインに失敗しました。";
      setLoginError(
        message === "Failed to fetch"
          ? "ログインAPIに接続できませんでした。NEXT_PUBLIC_AUTH_API_BASE_URL と Worker のCORS設定を確認してください。"
          : message,
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <AuthShell>
      <form className="auth-form auth-form--simple" onSubmit={handleSubmit}>
        <label className="auth-question-field">
          <span className="auth-question-text">{question}</span>
          <input
            type="password"
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            autoComplete="current-password"
            placeholder="回答を入力"
            required
          />
        </label>

        {loginError && <p className="auth-error">{loginError}</p>}

        <button
          className="primary-button auth-submit"
          type="submit"
          disabled={isSubmitting}
        >
          {isSubmitting ? "ログイン中…" : "ログイン"}
        </button>
      </form>
    </AuthShell>
  );
}

function ConfigErrorPanel({ message }: { message: string }) {
  return (
    <AuthShell>
      <div className="auth-copy">
        <h2>Supabase設定が未設定です</h2>
        <p>{message}</p>
      </div>
      <div className="auth-env-box">
        <code>NEXT_PUBLIC_SUPABASE_URL</code>
        <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>
      </div>
    </AuthShell>
  );
}

function SettingsPanel({
  theme,
  onChangeTheme,
}: {
  theme: UiTheme;
  onChangeTheme: (theme: UiTheme) => void;
}) {
  return (
    <div className="settings-menu" role="dialog" aria-label="設定">
      <div className="settings-menu-head">
        <div>
          <p className="eyebrow">SETTINGS</p>
          <h2>設定</h2>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-copy">
          <strong>表示モード</strong>
          <span>作業場所の明るさに合わせて切り替えできます。</span>
        </div>
        <div className="theme-segment" role="group" aria-label="表示モード">
          <button
            className={theme === "light" ? "is-active" : ""}
            type="button"
            onClick={() => onChangeTheme("light")}
            aria-pressed={theme === "light"}
          >
            ライト
          </button>
          <button
            className={theme === "dark" ? "is-active" : ""}
            type="button"
            onClick={() => onChangeTheme("dark")}
            aria-pressed={theme === "dark"}
          >
            ダーク
          </button>
        </div>
      </div>
    </div>
  );
}

function GearIcon() {
  return (
    <svg
      aria-hidden="true"
      className="settings-icon"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M19.1 13.2c.08-.4.12-.8.12-1.2s-.04-.8-.12-1.2l2.03-1.58-1.92-3.32-2.4.96a7.85 7.85 0 0 0-2.08-1.2L14.4 3h-3.84l-.36 2.66c-.74.28-1.43.68-2.04 1.2l-2.38-.96-1.92 3.32 2.02 1.58A6.44 6.44 0 0 0 5.76 12c0 .4.04.8.12 1.2l-2.02 1.58 1.92 3.32 2.38-.96c.61.52 1.3.92 2.04 1.2l.36 2.66h3.84l.33-2.66a7.85 7.85 0 0 0 2.08-1.2l2.4.96 1.92-3.32-2.03-1.58Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Pill({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "good" | "warn" | "danger";
}) {
  return <span className={`pill pill--${tone}`}>{children}</span>;
}

function EmptyText({ children }: { children: ReactNode }) {
  return <p className="empty-text">{children}</p>;
}

type EditableExtractedRow = {
  row: ExtractedRow;
  warningLabels: string[];
};

type ManualExtractedRowDraft = {
  productCode: string;
  mmdd: string;
  quantity: string;
};

const emptyManualDraft: ManualExtractedRowDraft = {
  productCode: "",
  mmdd: "",
  quantity: "",
};

function getWarningLabel(type: MatchWarning["type"]) {
  if (type === "no_product") return "商品DB未登録";
  if (type === "no_key") return "キー未一致";
  return "数量不一致";
}

function buildEditableRows(result: ProcessResult): EditableExtractedRow[] {
  const rowMap = new Map(result.extracted.map((row) => [row.rowId, row]));
  const labels = new Map<string, Set<string>>();

  function add(rowId: string, label: string) {
    if (!rowMap.has(rowId)) return;
    const current = labels.get(rowId) ?? new Set<string>();
    current.add(label);
    labels.set(rowId, current);
  }

  for (const warning of result.matchResult.warnings) {
    const label = getWarningLabel(warning.type);

    if (warning.rowId) {
      add(warning.rowId, label);
      continue;
    }

    if (warning.type === "no_product") {
      for (const row of result.extracted) {
        if (row.productCode === warning.productCode) add(row.rowId, label);
      }
      continue;
    }

    for (const row of result.extracted) {
      if (
        row.productCode === warning.productCode &&
        (!warning.key || row.key === warning.key)
      ) {
        add(row.rowId, label);
      }
    }
  }

  const editableRows = result.extracted.map((row, originalIndex) => ({
    row,
    warningLabels: [...(labels.get(row.rowId) ?? new Set<string>())],
    originalIndex,
  }));

  const productCodeWarningMap = new Map<string, boolean>();
  for (const item of editableRows) {
    if (item.warningLabels.length > 0) {
      productCodeWarningMap.set(item.row.productCodeLc, true);
    } else if (!productCodeWarningMap.has(item.row.productCodeLc)) {
      productCodeWarningMap.set(item.row.productCodeLc, false);
    }
  }

  return editableRows
    .sort((a, b) => {
      const aGroupHasWarning = productCodeWarningMap.get(a.row.productCodeLc)
        ? 1
        : 0;
      const bGroupHasWarning = productCodeWarningMap.get(b.row.productCodeLc)
        ? 1
        : 0;

      return (
        bGroupHasWarning - aGroupHasWarning ||
        a.row.productCodeLc.localeCompare(b.row.productCodeLc) ||
        b.warningLabels.length - a.warningLabels.length ||
        a.originalIndex - b.originalIndex
      );
    })
    .map(({ originalIndex, ...item }) => item);
}

function getCorrectionValue(
  correction: RowCorrection | undefined,
  key: Exclude<keyof RowCorrection, "deleted" | "restored" | "addToPrevious">,
  fallback: string,
) {
  const value = correction?.[key];
  return value === undefined ? fallback : value;
}

function getProductDbKeys(record: ProductHubRecord | undefined) {
  if (!record) return [];
  return record.orders
    .map((order, index) =>
      order ? { label: `オーダー${index + 1}`, value: order } : null,
    )
    .filter((item): item is { label: string; value: string } => Boolean(item));
}

const OTHER_CATEGORY_OPTIONS = ["新商品", "試し買い", "備品"] as const;

function OtherRowsTable({
  rows,
  corrections,
  onChange,
  onResetRow,
  onDeleteRow,
  isProcessing,
}: {
  rows: OtherPackingRow[];
  corrections: RowCorrectionMap;
  onChange: (rowId: string, patch: RowCorrection) => void;
  onResetRow: (rowId: string) => void;
  onDeleteRow: (rowId: string) => void;
  isProcessing: boolean;
}) {
  if (rows.length === 0) return null;

  return (
    <div className="other-table-section">
      <div className="other-table-title">
        <div>
          <h3>その他</h3>
          <p>
            備考に「●商品コード▲mmdd-数量」がない行です。分類・品名・備考を入力して、入庫リストの末尾にその他として追加します。
          </p>
        </div>
        <Pill tone="warn">{rows.length}行</Pill>
      </div>

      <div
        className="warning-fix-table-wrap"
        role="region"
        aria-label="その他テーブル"
      >
        <table className="warning-fix-table other-fix-table">
          <thead>
            <tr>
              <th>画像</th>
              <th>分類</th>
              <th>品名</th>
              <th>梱包数</th>
              <th>備考</th>
              <th>商品情報</th>
              <th>箱詰め備考</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const correction = corrections[row.rowId];
              const category = getCorrectionValue(
                correction,
                "category",
                row.category,
              );
              const itemName = getCorrectionValue(
                correction,
                "itemName",
                row.itemName,
              );
              const note = getCorrectionValue(correction, "note", row.note);
              const changed =
                category !== row.category ||
                itemName !== row.itemName ||
                note !== row.note;

              return (
                <tr
                  className={`other-fix-row ${changed ? "is-edited" : ""}`}
                  key={row.rowId}
                >
                  <td className="other-image-cell">
                    {row.image ? (
                      <img src={row.image.dataUrl} alt="その他商品画像" />
                    ) : (
                      <span>画像なし</span>
                    )}
                  </td>
                  <td className="other-edit-cell other-edit-cell--category">
                    <input
                      aria-label="その他の分類"
                      list="other-category-options"
                      type="text"
                      value={category}
                      placeholder="分類"
                      onChange={(event) =>
                        onChange(row.rowId, { category: event.target.value })
                      }
                    />
                  </td>
                  <td className="other-edit-cell other-edit-cell--name">
                    <input
                      aria-label="その他の品名"
                      type="text"
                      value={itemName}
                      placeholder="品名"
                      onChange={(event) =>
                        onChange(row.rowId, { itemName: event.target.value })
                      }
                    />
                  </td>
                  <td className="other-count-cell">
                    {row.packingQuantity ?? "未取得"}
                  </td>
                  <td className="other-edit-cell other-edit-cell--note">
                    <input
                      aria-label="その他の備考"
                      type="text"
                      value={note}
                      placeholder="備考"
                      onChange={(event) =>
                        onChange(row.rowId, { note: event.target.value })
                      }
                    />
                  </td>
                  <td className="other-info-cell">{row.productInfo}</td>
                  <td className="other-note-cell">{row.sourceNote}</td>
                  <td className="warning-action-cell">
                    <div className="warning-action-buttons">
                      <button
                        className="secondary-button warning-reset-button"
                        type="button"
                        onClick={() => onResetRow(row.rowId)}
                        disabled={!changed || isProcessing}
                      >
                        元に戻す
                      </button>
                      <button
                        className="secondary-button warning-delete-button"
                        type="button"
                        onClick={() => onDeleteRow(row.rowId)}
                        disabled={isProcessing}
                      >
                        削除
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <datalist id="other-category-options">
          {OTHER_CATEGORY_OPTIONS.map((option) => (
            <option key={option} value={option} />
          ))}
        </datalist>
      </div>
    </div>
  );
}

function RmRatioCell({
  ratios,
  productCodeLc,
}: {
  ratios: ProcessResult["rmRatios"];
  productCodeLc: string;
}) {
  if (ratios === undefined)
    return <span className="rm-ratio-empty">再処理で表示</span>;
  if (ratios === null)
    return <span className="rm-ratio-empty">取得失敗</span>;
  const lines = ratios[productCodeLc] ?? [];
  if (lines.length === 0)
    return <span className="rm-ratio-empty">レシピなし</span>;

  // 本体の数を出す。付属品はマウスを乗せたときの説明にだけ出す
  const mainLines = lines.filter((line) => line.role === "main");
  const shown = mainLines.length > 0 ? mainLines : lines;
  const groups = new Map<number, string[]>();
  for (const line of shown) {
    const label = line.spec || line.itemName;
    groups.set(line.rm, [...(groups.get(line.rm) ?? []), label]);
  }
  const title = lines
    .map((line) =>
      `${line.role === "accessory" ? "付属品" : "本体"} ${line.itemName} ${line.spec} … NE1:RM${line.rm}`.replace(/\s+/g, " "),
    )
    .join("\n");

  return (
    <div className="rm-ratio-list" title={title}>
      {[...groups.entries()].map(([rm, labels]) => (
        <span key={rm} className={rm === 1 ? "" : "is-multiple"}>
          <strong>NE1:RM{rm}</strong>
          {shown.length > 1 && (
            <small>{labels.filter(Boolean).join("、")}</small>
          )}
        </span>
      ))}
    </div>
  );
}

function ExtractedRowsEditPanel({
  result,
  corrections,
  onChange,
  onResetRow,
  onDeleteRow,
  onAddManualRow,
  onApply,
  onSetRestored,
  isProcessing,
}: {
  result: ProcessResult;
  corrections: RowCorrectionMap;
  onChange: (rowId: string, patch: RowCorrection) => void;
  onResetRow: (rowId: string) => void;
  onDeleteRow: (rowId: string) => void;
  onSetRestored: (rowId: string, restored: boolean) => void;
  onAddManualRow: (draft: ManualExtractedRowDraft) => void;
  onApply: () => void;
  isProcessing: boolean;
}) {
  const rows = useMemo(
    () =>
      buildEditableRows(result).filter(
        ({ row }) => !corrections[row.rowId]?.deleted,
      ),
    [result, corrections],
  );
  const otherRows = useMemo(
    () => result.otherRows.filter((row) => !corrections[row.rowId]?.deleted),
    [result.otherRows, corrections],
  );
  // 本体が届いていない可能性があるため入庫から外している行
  const notArrivedRows = useMemo(
    () =>
      (result.sourceExtractedRows ?? []).filter(
        (row) =>
          row.notArrivedReason &&
          !corrections[row.rowId]?.restored &&
          !corrections[row.rowId]?.deleted,
      ),
    [result.sourceExtractedRows, corrections],
  );
  const productHubIndex = useMemo(() => {
    const map = new Map<string, ProductHubRecord>();
    for (const record of result.productHubRecords) {
      map.set(record.productCodeLc, record);
    }
    return map;
  }, [result.productHubRecords]);
  const [manualDraft, setManualDraft] =
    useState<ManualExtractedRowDraft>(emptyManualDraft);
  const normalizedManualMmdd = manualDraft.mmdd.replace(/\D/g, "").slice(0, 4);
  const normalizedManualQuantity = manualDraft.quantity
    .replace(/,/g, "")
    .trim();
  const canAddManualRow =
    manualDraft.productCode.trim().length > 0 &&
    normalizedManualMmdd.length === 4 &&
    Number.isFinite(Number(normalizedManualQuantity)) &&
    Number(normalizedManualQuantity) > 0 &&
    !isProcessing;

  function handleAddManualRow() {
    if (!canAddManualRow) return;
    onAddManualRow({
      productCode: manualDraft.productCode.trim(),
      mmdd: normalizedManualMmdd,
      quantity: normalizedManualQuantity,
    });
    setManualDraft(emptyManualDraft);
  }

  if (rows.length === 0 && otherRows.length === 0 && notArrivedRows.length === 0) return null;

  const warningRowCount = rows.filter(
    (item) => item.warningLabels.length > 0,
  ).length;

  return (
    <section className="warning-fix-panel warning-fix-panel--table">
      <div className="section-title-row">
        <div>
          <p className="eyebrow">EDIT</p>
          <h2>商品一覧/修正</h2>
          <p>
            商品名・オーダー状況はSupabase
            productsから取得します。配送依頼書にない商品も手入力で追加できます。
          </p>
        </div>
        <Pill
          tone={warningRowCount > 0 || otherRows.length > 0 ? "warn" : "good"}
        >
          商品{rows.length}行 / その他{otherRows.length}行 / 警告
          {warningRowCount}行
        </Pill>
      </div>

      <div className="manual-row-add-card" aria-label="商品行を手入力で追加">
        <div className="manual-row-add-copy">
          <strong>商品行を手入力で追加</strong>
          <span>
            配送依頼書に載っていない商品を、商品コード・オーダー日・オーダー数で追加できます。
          </span>
        </div>
        <div className="manual-row-add-fields">
          <label>
            <span>商品コード</span>
            <input
              type="text"
              value={manualDraft.productCode}
              placeholder="例: sample-01"
              onChange={(event) =>
                setManualDraft((current) => ({
                  ...current,
                  productCode: event.target.value,
                }))
              }
            />
          </label>
          <label>
            <span>オーダー日</span>
            <input
              type="text"
              inputMode="numeric"
              maxLength={4}
              value={manualDraft.mmdd}
              placeholder="0423"
              onChange={(event) =>
                setManualDraft((current) => ({
                  ...current,
                  mmdd: event.target.value,
                }))
              }
            />
          </label>
          <label>
            <span>オーダー数</span>
            <input
              type="text"
              inputMode="numeric"
              value={manualDraft.quantity}
              placeholder="20"
              onChange={(event) =>
                setManualDraft((current) => ({
                  ...current,
                  quantity: event.target.value,
                }))
              }
            />
          </label>
          <button
            className="secondary-button manual-row-add-button"
            type="button"
            onClick={handleAddManualRow}
            disabled={!canAddManualRow}
          >
            行を追加
          </button>
        </div>
      </div>

      {notArrivedRows.length > 0 && (
        <div className="not-arrived-card" role="region" aria-label="入庫から外した行">
          <div className="not-arrived-head">
            <strong>本体未入荷の可能性があるため、入庫対象から除外した行 {notArrivedRows.length}件</strong>
            <span>
              ケース等の付属品の行にのみ記載があり、同じ付属品を使用する別のバリエーションには本体の行がある商品です。
              NEの在庫・オーダーの消し込み・原価計算の対象外としています。入荷済みの場合は「入庫に戻す」を選択してください。
            </span>
          </div>
          <ul>
            {notArrivedRows.map((row) => (
              <li key={row.rowId}>
                <div>
                  <strong>{row.productCode}</strong>
                  <span className="not-arrived-key">{row.key}</span>
                  <small>
                    梱包数 {row.packingQuantities.length ? row.packingQuantities.join(" / ") : "未取得"}・{row.sourceFile}
                  </small>
                  <p>{row.notArrivedReason}</p>
                </div>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => onSetRestored(row.rowId, true)}
                  disabled={isProcessing}
                >
                  入庫に戻す
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {rows.length > 0 && (
        <div
          className="warning-fix-table-wrap"
          role="region"
          aria-label="商品一覧修正テーブル"
        >
          <table className="warning-fix-table">
            <thead>
              <tr className="warning-fix-group-row">
                <th rowSpan={2}>状態</th>
                <th rowSpan={2}>商品コード</th>
                <th rowSpan={2}>商品名</th>
                <th rowSpan={2}>商品DBオーダー状況</th>
                <th
                  rowSpan={2}
                  title="NEの1つに対して、ラクマートで何個か（商品DBの発注レシピの値）"
                >
                  NE1:RM
                </th>
                <th
                  className="warning-group-header warning-group-header--delivery"
                  colSpan={3}
                >
                  配送依頼書
                </th>
                <th
                  className="warning-group-header warning-group-header--manual"
                  colSpan={4}
                >
                  手動修正
                </th>
                <th rowSpan={2}>操作</th>
              </tr>
              <tr className="warning-fix-column-row">
                <th className="warning-delivery-start">備考</th>
                <th>梱包数</th>
                <th>元ファイル</th>
                <th className="warning-manual-start">商品コード</th>
                <th>オーダー日</th>
                <th>オーダー数</th>
                <th>修正後キー</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ row, warningLabels }) => {
                const hasWarning = warningLabels.length > 0;
                const correction = corrections[row.rowId];
                const productCode = getCorrectionValue(
                  correction,
                  "productCode",
                  row.productCode,
                );
                const mmdd = getCorrectionValue(correction, "mmdd", row.mmdd);
                const quantity = getCorrectionValue(
                  correction,
                  "quantity",
                  String(row.quantity),
                );
                const nextKey = `${mmdd || row.mmdd}-${quantity || row.quantity}`;
                const changed =
                  productCode !== row.productCode ||
                  mmdd !== row.mmdd ||
                  quantity !== String(row.quantity);
                const productRecord =
                  productHubIndex.get(productCode.trim().toLowerCase()) ??
                  productHubIndex.get(row.productCodeLc);
                const productDbKeys = getProductDbKeys(productRecord);

                return (
                  <tr
                    className={`warning-fix-row ${hasWarning ? "has-warning" : ""} ${changed ? "is-edited" : ""}`}
                    key={row.rowId}
                  >
                    <td className="warning-status-cell">
                      <div
                        className={`warning-labels ${hasWarning ? "" : "warning-labels--ok"}`}
                      >
                        {hasWarning ? (
                          warningLabels.map((label) => (
                            <span key={label}>{label}</span>
                          ))
                        ) : (
                          <span>OK</span>
                        )}
                        {row.notArrivedReason && (
                          <span title={row.notArrivedReason}>手動で入庫に戻した</span>
                        )}
                      </div>
                    </td>
                    <td className="warning-code-cell">
                      <strong>{row.productCode}</strong>
                      {row.sourceFile === "手入力" && <small>手入力</small>}
                    </td>
                    <td className="warning-product-name-cell">
                      {productRecord?.productName ? (
                        <strong>{productRecord.productName}</strong>
                      ) : (
                        <span>商品名未取得</span>
                      )}
                    </td>
                    <td className="warning-db-keys-cell">
                      {productDbKeys.length > 0 ? (
                        <div className="warning-db-key-list warning-db-key-list--table">
                          {productDbKeys.map((item) => (
                            <span
                              key={`${row.rowId}-${item.label}-${item.value}`}
                            >
                              <small>{item.label}</small>
                              <strong>{item.value}</strong>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <strong className="warning-db-key-empty">
                          {productRecord ? "登録キーなし" : "商品DB未登録"}
                        </strong>
                      )}
                    </td>
                    <td className="warning-rm-ratio-cell">
                      <RmRatioCell
                        ratios={result.rmRatios}
                        productCodeLc={
                          productRecord?.productCodeLc ?? row.productCodeLc
                        }
                      />
                    </td>
                    <td className="warning-delivery-start">{row.sourceKey}</td>
                    <td>
                      {row.packingQuantities.length
                        ? row.packingQuantities.join(" / ")
                        : "未取得"}
                    </td>
                    <td className="warning-source-cell" title={row.sourceFile}>
                      {row.sourceFile}
                    </td>
                    <td className="warning-edit-cell warning-edit-cell--code warning-manual-start">
                      <input
                        aria-label={`${row.productCode} の修正商品コード`}
                        type="text"
                        value={productCode}
                        onChange={(event) =>
                          onChange(row.rowId, {
                            productCode: event.target.value,
                          })
                        }
                      />
                    </td>
                    <td className="warning-edit-cell warning-edit-cell--short">
                      <input
                        aria-label={`${row.productCode} のオーダー日`}
                        type="text"
                        inputMode="numeric"
                        maxLength={4}
                        value={mmdd}
                        onChange={(event) =>
                          onChange(row.rowId, { mmdd: event.target.value })
                        }
                      />
                    </td>
                    <td className="warning-edit-cell warning-edit-cell--short">
                      <input
                        aria-label={`${row.productCode} のオーダー数`}
                        type="text"
                        inputMode="numeric"
                        value={quantity}
                        onChange={(event) =>
                          onChange(row.rowId, { quantity: event.target.value })
                        }
                      />
                    </td>
                    <td className="warning-next-key-cell">
                      <strong>{nextKey}</strong>
                    </td>
                    <td className="warning-action-cell">
                      <div className="warning-action-buttons">
                        <button
                          className="secondary-button warning-reset-button"
                          type="button"
                          onClick={() => onResetRow(row.rowId)}
                          disabled={!changed || isProcessing}
                        >
                          元に戻す
                        </button>
                        {row.notArrivedReason ? (
                          <button
                            className="secondary-button warning-delete-button"
                            type="button"
                            onClick={() => onSetRestored(row.rowId, false)}
                            disabled={isProcessing}
                          >
                            外す
                          </button>
                        ) : (
                          <button
                            className="secondary-button warning-delete-button"
                            type="button"
                            onClick={() => onDeleteRow(row.rowId)}
                            disabled={isProcessing}
                          >
                            削除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <OtherRowsTable
        rows={otherRows}
        corrections={corrections}
        onChange={onChange}
        onResetRow={onResetRow}
        onDeleteRow={onDeleteRow}
        isProcessing={isProcessing}
      />

      <div className="warning-fix-actions">
        <button
          className="primary-button"
          type="button"
          onClick={onApply}
          disabled={isProcessing}
        >
          {isProcessing ? "再処理中…" : "修正を反映して再処理"}
        </button>
      </div>
    </section>
  );
}

function PreviewTable({ rows }: { rows: Record<string, unknown>[] }) {
  if (rows.length === 0)
    return <EmptyText>表示するデータがありません。</EmptyText>;
  const headers = Object.keys(rows[0]);
  const visibleRows = rows.slice(0, 200);
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {headers.map((header) => (
              <th key={header}>{header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {headers.map((header) => (
                <td key={header}>{String(row[header] ?? "")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > visibleRows.length && (
        <p className="table-note">
          先頭{visibleRows.length}件のみ表示しています。
        </p>
      )}
    </div>
  );
}

function toExtractedPreview(rows: ExtractedRow[]) {
  return rows.map((row) => ({
    商品コード: row.productCode,
    MMDD: row.mmdd,
    読み取り数量: row.quantity,
    消し込みキー: row.key,
    梱包数: row.packingQuantities.length
      ? row.packingQuantities.join(" / ")
      : "",
    数量判定: row.quantityMismatch ? "数量不一致" : "OK",
    元ファイル: row.sourceFile,
    箱詰め備考: row.sourceNote,
  }));
}

function toOtherPreview(rows: OtherPackingRow[]) {
  return rows.map((row) => ({
    画像: row.image ? "画像あり" : "画像なし",
    分類: row.category,
    品名: row.itemName,
    梱包数: row.packingQuantity ?? "",
    備考: row.note,
    商品情報: row.productInfo,
    箱詰め備考: row.sourceNote,
    元ファイル: row.sourceFile,
  }));
}

function tabCount(result: ProcessResult | null, tab: PreviewTab) {
  if (!result) return 0;
  if (tab === "extracted") return result.extracted.length;
  if (tab === "other") return result.otherRows.length;
  if (tab === "ne") return result.neRows.length;
  if (tab === "productDb") return result.productDbUpdateRows.length;
  return result.nyukoRows.length;
}

type RunOptions = {
  keepCurrentResult?: boolean;
  keepActiveTab?: boolean;
  preserveScroll?: boolean;
};

function restoreWindowPosition(position: { x: number; y: number } | null) {
  if (!position || typeof window === "undefined") return;

  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      window.scrollTo({
        left: position.x,
        top: position.y,
        behavior: "auto",
      });
    });
  });
}

function reflectStatusLabel(status: ReflectStatus) {
  if (status === "exported") return "出力済み";
  if (status === "updating") return "更新中";
  if (status === "done") return "完了";
  if (status === "skipped") return "スキップ";
  if (status === "error") return "エラー";
  return "未処理";
}

function isReflectStepPassed(status: ReflectStatus) {
  return status === "done" || status === "skipped";
}

export default function NyukoApp() {
  const [files, setFiles] = useState<SelectedFiles>(emptyFiles);
  const [unknownFiles, setUnknownFiles] = useState<File[]>([]);
  const [productHubSettings, setProductHubSettings] =
    useState<ProductHubSettings>(() => buildProductHubSettings());
  const [authLoading, setAuthLoading] = useState(true);
  const [authEmail, setAuthEmail] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [isProductHubPanelOpen, setIsProductHubPanelOpen] = useState(false);
  const [isNeConnectionPanelOpen, setIsNeConnectionPanelOpen] = useState(false);
  const [isSettingsPanelOpen, setIsSettingsPanelOpen] = useState(false);
  const [isNeConnectionTesting, setIsNeConnectionTesting] = useState(false);
  const [neConnection, setNeConnection] = useState<NeConnectionState>(() => ({
    status: getNeSyncWorkerConfigError() ? "not-configured" : "idle",
    message:
      getNeSyncWorkerConfigError() ??
      "ログイン後にNE Worker・NE APIの接続状態を自動確認します。",
    checkedAt: null,
    reauthUrl: null,
    companyName: null,
    accessTokenEndDate: null,
    refreshTokenEndDate: null,
  }));
  const [uiTheme, setUiTheme] = useState<UiTheme>(getInitialUiTheme);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProcessResult | null>(null);
  const [manualRows, setManualRows] = useState<ExtractedRow[]>([]);
  const [corrections, setCorrections] = useState<RowCorrectionMap>({});
  const [activeTab, setActiveTab] = useState<PreviewTab>("extracted");
  const [reflectStatus, setReflectStatus] =
    useState<ReflectStatusMap>(initialReflectStatus);
  const [reflectError, setReflectError] = useState<string | null>(null);
  const [neReauthUrl, setNeReauthUrl] = useState<string | null>(null);
  const [workStateNotice, setWorkStateNotice] = useState<string | null>(null);
  const [costRules, setCostRules] = useState<CostRules>(emptyCostRules);
  const [costRulesLoading, setCostRulesLoading] = useState(false);
  const [costRulesError, setCostRulesError] = useState<string | null>(null);
  const [costOnlyMode, setCostOnlyMode] = useState(false);
  const [backfillMessage, setBackfillMessage] = useState<string | null>(null);
  const [costRegistration, setCostRegistration] =
    useState<CostRegistrationState | null>(null);
  // 上乗せ先の候補（商品ごとの「この便より前でいちばん新しい便」）。null = まだ調べていない・調べられない
  const [previousLots, setPreviousLots] = useState<Map<string, PreviousLot> | null>(null);
  const [previousLotsError, setPreviousLotsError] = useState<string | null>(null);
  const bulkInputRef = useRef<HTMLInputElement>(null);
  const hasCheckedSavedWorkStateRef = useRef(false);
  const isLoggedIn = Boolean(productHubSettings.accessToken);

  useEffect(() => {
    if (typeof window === "undefined") return;
    document.documentElement.dataset.theme = uiTheme;
    window.localStorage.setItem(UI_THEME_STORAGE_KEY, uiTheme);
  }, [uiTheme]);

  useEffect(() => {
    let isMounted = true;

    function applySession(accessToken: string, email: string) {
      if (!isMounted) return;
      setAuthEmail(email);
      setProductHubSettings(buildProductHubSettings(accessToken));
    }

    if (!supabase) {
      setAuthLoading(false);
      return () => {
        isMounted = false;
      };
    }

    supabase.auth.getSession().then(({ data }) => {
      const session = data.session;
      applySession(session?.access_token ?? "", session?.user.email ?? "");
      if (isMounted) setAuthLoading(false);
    });

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      applySession(session?.access_token ?? "", session?.user.email ?? "");
      if (isMounted) setAuthLoading(false);
    });

    return () => {
      isMounted = false;
      data.subscription.unsubscribe();
    };
  }, []);

  async function runNeConnectionTest() {
    const workerConfigError = getNeSyncWorkerConfigError();
    if (workerConfigError) {
      setNeConnection({
        status: "not-configured",
        message: workerConfigError,
        checkedAt: new Date().toISOString(),
        reauthUrl: null,
        companyName: null,
        accessTokenEndDate: null,
        refreshTokenEndDate: null,
      });
      return;
    }

    const accessToken = productHubSettings.accessToken.trim();
    if (!accessToken) return;

    setIsNeConnectionTesting(true);
    setNeConnection((current) => ({
      ...current,
      status: "checking",
      message: "NE Worker・NE APIへの接続を確認しています…",
      reauthUrl: null,
    }));

    try {
      const connection = await testNextEngineConnection(accessToken);
      const checkedAt = connection.checkedAt ?? new Date().toISOString();

      if (connection.ok && connection.neConnected) {
        setNeReauthUrl(null);
        setNeConnection({
          status: "connected",
          message: connection.message || "NE Worker・NE APIともに接続正常です。",
          checkedAt,
          reauthUrl: null,
          companyName: connection.companyName ?? null,
          accessTokenEndDate: connection.accessTokenEndDate ?? null,
          refreshTokenEndDate: connection.refreshTokenEndDate ?? null,
        });
        return;
      }

      if (
        connection.code === "NE_TOKEN_EXPIRED" ||
        connection.code === "NE_NOT_CONNECTED" ||
        connection.reauthRequired
      ) {
        setNeConnection({
          status: "reauth",
          message:
            connection.message ||
            connection.error ||
            "NE認証をやり直してください。",
          checkedAt,
          reauthUrl: connection.reauthUrl ?? null,
          companyName: connection.companyName ?? null,
          accessTokenEndDate: connection.accessTokenEndDate ?? null,
          refreshTokenEndDate: connection.refreshTokenEndDate ?? null,
        });
        if (connection.reauthUrl) setNeReauthUrl(connection.reauthUrl);
        return;
      }

      setNeConnection({
        status: "error",
        message:
          connection.message ||
          connection.error ||
          "NE APIの接続確認中にエラーが発生しました。",
        checkedAt,
        reauthUrl: connection.reauthUrl ?? null,
        companyName: connection.companyName ?? null,
        accessTokenEndDate: connection.accessTokenEndDate ?? null,
        refreshTokenEndDate: connection.refreshTokenEndDate ?? null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setNeConnection({
        status: "worker-error",
        message:
          message === "Failed to fetch"
            ? "NE Workerに接続できませんでした。Worker URL・デプロイ状況・CORS設定を確認してください。"
            : message,
        checkedAt: new Date().toISOString(),
        reauthUrl: null,
        companyName: null,
        accessTokenEndDate: null,
        refreshTokenEndDate: null,
      });
    } finally {
      setIsNeConnectionTesting(false);
    }
  }

  async function loadCostRules() {
    setCostRulesLoading(true);
    try {
      setCostRules(await fetchCostRules());
      setCostRulesError(null);
    } catch (err) {
      setCostRulesError(
        err instanceof Error ? err.message : "原価ルールを読み込めませんでした。",
      );
    } finally {
      setCostRulesLoading(false);
    }
  }

  useEffect(() => {
    if (authLoading || !isLoggedIn) return;
    void loadCostRules();
    // ログイン時に1回読み込む（保存のたびに再読み込みする）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, isLoggedIn]);

  useEffect(() => {
    if (authLoading || !isLoggedIn) return;
    void runNeConnectionTest();
    // ログイン成立時に1回だけ実通信で確認する。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, isLoggedIn]);

  useEffect(() => {
    if (authLoading || !isLoggedIn || hasCheckedSavedWorkStateRef.current)
      return;
    hasCheckedSavedWorkStateRef.current = true;

    void (async () => {
      const savedState = await readSavedWorkState();
      if (!savedState) return;

      const shouldRestore = window.confirm(
        `前回の作業途中データがあります。復元しますか？
保存日時: ${formatSavedAt(savedState.savedAt)}

復元しない場合、前回の作業状態は破棄されます。`,
      );

      if (!shouldRestore) {
        clearSavedWorkState();
        return;
      }

      setResult(savedState.result);
      setManualRows(savedState.manualRows);
      setCorrections(savedState.corrections);
      setActiveTab(savedState.activeTab);
      setReflectStatus(savedState.reflectStatus);
      setReflectError(savedState.reflectError);
      setNeReauthUrl(savedState.neReauthUrl);
      setCostRegistration(savedState.costRegistration ?? null);
      setCostOnlyMode(savedState.costOnlyMode ?? false);
      setError(null);
      setWorkStateNotice(
        "前回の作業状態を復元しました。必要ならこのまま更新・出力を続行できます。",
      );
    })();
  }, [authLoading, isLoggedIn]);

  useEffect(() => {
    if (!result) return;

    // 入力のたびに書き込まないよう、少し待ってから保存する
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void saveWorkState({
        version: 1,
        savedAt: new Date().toISOString(),
        result,
        manualRows,
        corrections,
        activeTab,
        reflectStatus,
        reflectError,
        neReauthUrl,
        costRegistration,
        costOnlyMode,
      }).then((saved) => {
        if (cancelled) return;
        if (!saved) {
          setWorkStateNotice(WORK_STATE_SAVE_FAILED_NOTICE);
        } else {
          setWorkStateNotice((current) =>
            current === WORK_STATE_SAVE_FAILED_NOTICE ? null : current,
          );
        }
      });
    }, 400);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeTab,
    corrections,
    costOnlyMode,
    costRegistration,
    manualRows,
    neReauthUrl,
    reflectError,
    reflectStatus,
    result,
  ]);

  async function handleLogout() {
    setError(null);
    setResult(null);
    setManualRows([]);
    setCorrections({});
    setReflectStatus(initialReflectStatus);
    setCostRegistration(null);
    setReflectError(null);
    setWorkStateNotice(null);
    clearSavedWorkState();
    setIsProductHubPanelOpen(false);
    setIsNeConnectionPanelOpen(false);
    setIsSettingsPanelOpen(false);

    // signOutの完了イベントを待たずに画面状態を先にログアウトへ倒す。
    // 入庫一括専用の保存キーだけを消し、商品DB側のログイン状態は消さない。
    setAuthEmail("");
    setProductHubSettings(buildProductHubSettings(""));

    try {
      const { error: signOutError } =
        (await supabase?.auth.signOut({ scope: "local" })) ?? {};
      if (signOutError) {
        console.warn("Supabase signOut failed:", signOutError.message);
      }
    } catch (signOutError) {
      console.warn("Supabase signOut failed:", signOutError);
    } finally {
      clearNyukoSupabaseAuthStorage();
      setAuthLoading(false);
    }
  }

  const configError = getSupabaseConfigError();

  const productHubReady = Boolean(
    productHubSettings.apiUrl.trim() &&
      productHubSettings.apiKey.trim() &&
      productHubSettings.accessToken.trim(),
  );
  const canRun =
    files.packingFiles.length > 0 && productHubReady && !isProcessing;
  const selectedFileCount = files.packingFiles.length;

  function openBulkFilePicker() {
    bulkInputRef.current?.click();
  }

  function handleDropZoneKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openBulkFilePicker();
    }
  }

  function handleDragLeaveInside(
    event: DragEvent<HTMLElement>,
    onLeave: () => void,
  ) {
    const nextTarget = event.relatedTarget as Node | null;
    if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
      onLeave();
    }
  }

  function handleDropZoneDragLeave(event: DragEvent<HTMLDivElement>) {
    handleDragLeaveInside(event, () => setIsDragging(false));
  }

  function acceptFiles(incoming: File[]) {
    setError(null);
    setResult(null);
    setManualRows([]);
    setCorrections({});
    setReflectStatus(initialReflectStatus);
    setCostRegistration(null);
    setReflectError(null);
    setWorkStateNotice(null);
    clearSavedWorkState();
    setFiles((current) => mergeFiles(current, incoming));
    const unknown = incoming.filter(
      (file) => detectFileRole(file) === "unknown",
    );
    if (unknown.length > 0) {
      setUnknownFiles((current) => [...current, ...unknown]);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
    acceptFiles(Array.from(event.dataTransfer.files));
  }

  function handleBulkInput(event: ChangeEvent<HTMLInputElement>) {
    acceptFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  }

  function removePackingFile(targetIndex: number) {
    setError(null);
    setResult(null);
    setManualRows([]);
    setCorrections({});
    setReflectStatus(initialReflectStatus);
    setCostRegistration(null);
    setReflectError(null);
    setWorkStateNotice(null);
    clearSavedWorkState();
    setFiles((current) => ({
      packingFiles: current.packingFiles.filter(
        (_, index) => index !== targetIndex,
      ),
    }));
  }

  function removeUnknownFile(targetIndex: number) {
    setUnknownFiles((current) =>
      current.filter((_, index) => index !== targetIndex),
    );
  }

  function updateCorrection(rowId: string, patch: RowCorrection) {
    setCorrections((current) => ({
      ...current,
      [rowId]: {
        ...(current[rowId] ?? {}),
        ...patch,
      },
    }));
  }

  function resetCorrection(rowId: string) {
    setCorrections((current) => {
      const next = { ...current };
      delete next[rowId];
      return next;
    });
  }

  async function deleteRow(rowId: string) {
    const nextCorrections: RowCorrectionMap = {
      ...corrections,
      [rowId]: {
        ...(corrections[rowId] ?? {}),
        deleted: true,
      },
    };
    setCorrections(nextCorrections);
    await runWithCorrections(nextCorrections, {
      keepActiveTab: true,
      keepCurrentResult: true,
      preserveScroll: true,
    });
  }

  // 「前の便の原価に上乗せ」の切り替え。上乗せにした行は入庫（NE・オーダーの消し込み・入庫リスト）から外れる
  async function setRowsAddToPrevious(rowIds: string[], addToPrevious: boolean) {
    if (rowIds.length === 0) return;
    const nextCorrections: RowCorrectionMap = { ...corrections };
    for (const rowId of rowIds) {
      nextCorrections[rowId] = { ...(corrections[rowId] ?? {}), addToPrevious };
    }
    setCorrections(nextCorrections);
    await runWithCorrections(nextCorrections, {
      keepActiveTab: true,
      keepCurrentResult: true,
      preserveScroll: true,
    });
  }

  async function setRowRestored(rowId: string, restored: boolean) {
    const nextCorrections: RowCorrectionMap = {
      ...corrections,
      [rowId]: {
        ...(corrections[rowId] ?? {}),
        restored,
      },
    };
    setCorrections(nextCorrections);
    await runWithCorrections(nextCorrections, {
      keepActiveTab: true,
      keepCurrentResult: true,
      preserveScroll: true,
    });
  }

  async function runWithCorrections(
    nextCorrections: RowCorrectionMap,
    options: RunOptions = {},
    nextManualRows: ExtractedRow[] = manualRows,
  ) {
    const scrollPosition =
      options.preserveScroll && typeof window !== "undefined"
        ? { x: window.scrollX, y: window.scrollY }
        : null;

    setIsProcessing(true);
    setError(null);
    if (!options.keepCurrentResult) {
      setResult(null);
    }

    try {
      const processResult = files.packingFiles.length > 0
        ? await runNyukoProcess(
            files,
            productHubSettings,
            nextCorrections,
            nextManualRows,
          )
        : result
          ? await runNyukoProcessFromRows(
              getReplaySourceExtractedRows(result, nextManualRows),
              getReplaySourceOtherRows(result),
              productHubSettings,
              nextCorrections,
              nextManualRows,
              { sources: result.costSources, errors: result.costSourceErrors },
            )
          : await runNyukoProcess(
              files,
              productHubSettings,
              nextCorrections,
              nextManualRows,
            );
      setResult(processResult);
      setReflectStatus(buildInitialReflectStatus(processResult));
      setReflectError(null);
      if (!options.keepActiveTab) {
        setActiveTab("extracted");
      }
      restoreWindowPosition(scrollPosition);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "処理中にエラーが発生しました。",
      );
      restoreWindowPosition(scrollPosition);
    } finally {
      setIsProcessing(false);
    }
  }

  async function handleRun() {
    await runWithCorrections(corrections);
  }

  async function handleApplyCorrections() {
    await runWithCorrections(corrections, {
      keepActiveTab: true,
      keepCurrentResult: true,
      preserveScroll: true,
    });
  }

  async function addManualRow(draft: ManualExtractedRowDraft) {
    const productCode = draft.productCode.trim();
    const mmdd = draft.mmdd.replace(/\D/g, "").slice(0, 4);
    const quantity = Number(draft.quantity.replace(/,/g, "").trim());
    if (
      !productCode ||
      mmdd.length !== 4 ||
      !Number.isFinite(quantity) ||
      quantity <= 0
    ) {
      setError(
        "手入力行は、商品コード・4桁のオーダー日・1以上のオーダー数を入力してください。",
      );
      return;
    }

    const normalizedQuantity = Math.trunc(quantity);
    const productCodeLc = productCode.toLowerCase();
    const rowId = `manual__${productCodeLc}__${mmdd}__${normalizedQuantity}__${Date.now()}`;
    const manualRow: ExtractedRow = {
      rowId,
      productCode,
      productCodeLc,
      mmdd,
      quantity: normalizedQuantity,
      receivedQuantity: normalizedQuantity,
      key: `${mmdd}-${normalizedQuantity}`,
      sourceKey: `${mmdd}-${normalizedQuantity}`,
      packingQuantities: [],
      quantityMismatch: false,
      sourceNote: "手入力",
      sourceFile: "手入力",
    };
    const nextManualRows = [...manualRows, manualRow];
    setManualRows(nextManualRows);
    await runWithCorrections(
      corrections,
      { keepActiveTab: true, keepCurrentResult: true, preserveScroll: true },
      nextManualRows,
    );
  }

  function clearAll() {
    setFiles(emptyFiles);
    setUnknownFiles([]);
    setError(null);
    setResult(null);
    setManualRows([]);
    setCorrections({});
    setReflectStatus(initialReflectStatus);
    setCostRegistration(null);
    setReflectError(null);
    setNeReauthUrl(null);
    setWorkStateNotice(null);
    clearSavedWorkState();
  }

  function resetCompletedWork() {
    const shouldReset = window.confirm(
      "今回の入庫作業をリセットしますか？\n保存済みの作業状態も削除されます。",
    );
    if (!shouldReset) return;
    clearAll();
  }

  function getEffectiveOtherRows() {
    if (!result) return [];
    return result.otherRows.flatMap((row) => {
      const correction = corrections[row.rowId];
      if (correction?.deleted) return [];
      return [
        {
          ...row,
          category: correction?.category ?? row.category,
          itemName: correction?.itemName ?? row.itemName,
          note: correction?.note ?? row.note,
        },
      ];
    });
  }

  function updateReflectStatus(
    key: keyof ReflectStatusMap,
    status: ReflectStatus,
  ) {
    setReflectStatus((current) => ({ ...current, [key]: status }));
  }

  function skipReflectStep(key: "productDb" | "ne") {
    if (
      !result ||
      reflectStatus[key] === "updating" ||
      isReflectStepPassed(reflectStatus[key])
    )
      return;

    const label = key === "productDb" ? "商品DB更新" : "NE更新";
    const detail =
      key === "productDb"
        ? "商品DBのorder_memo/rakumart_urlは更新されませんが、次のNE更新に進めます。"
        : "NEの商品マスタは更新されませんが、入庫リスト出力に進めます。";

    const shouldSkip = window.confirm(`${label}をスキップしますか？
${detail}`);
    if (!shouldSkip) return;

    setReflectError(null);
    if (key === "ne") setNeReauthUrl(null);
    updateReflectStatus(key, "skipped");
  }

  async function runCostRegistration(state: CostRegistrationState) {
    setCostRegistration({ ...state, status: "updating", message: "Supabaseへ登録しています…" });
    try {
      const registered = await registerCostReceipt(state.payload);
      const wantedSupplements = state.payload.supplements?.length ?? 0;
      if (wantedSupplements > 0 && !registered.supplements) {
        // 古い cost_lots.sql のままだと、上乗せが黙って無視される
        setCostRegistration({
          ...state,
          status: "error",
          result: registered,
          message:
            `便の登録は終わりましたが、前の便の原価への上乗せ（${wantedSupplements}件）は登録されていません。` +
            "Supabase の SQL Editor で supabase/cost_lots.sql を実行してから「再試行」してください（登録済みの便は二重に登録されません）。",
        });
        return;
      }
      setCostRegistration({
        ...state,
        status: "done",
        result: registered,
        message:
          state.payload.lots.length > 0
            ? `${state.payload.shipments.length}便・${state.payload.lots.length}件の原価をもとに、NEの在庫数と照合して登録しました。`
            : "前の便の原価への上乗せを登録しました。",
      });
    } catch (err) {
      setCostRegistration({
        ...state,
        status: "error",
        message:
          err instanceof Error
            ? err.message
            : "便ごとの在庫の登録中にエラーが発生しました。",
      });
    }
  }

  async function retryCostRegistration() {
    if (!costRegistration || costRegistration.status === "updating") return;
    await runCostRegistration(costRegistration);
  }

  // 過去の便を原価だけ登録する。NEの在庫数・型番と商品DBのオーダーには触れない。
  async function runBackfill() {
    if (!result || !costResult || costRegistration?.status === "updating") return;
    const errors = costResult.issues.filter((issue) => issue.level === "error");
    const shipmentLabels = costResult.shipments.map((s) => s.shipmentId).join("\n");
    const ok = window.confirm(
      `次の便を「原価だけ」登録します（NEの在庫数・型番、商品DBのオーダーは変更しません）。\n${shipmentLabels}\n\n` +
        (errors.length > 0 ? `原価計算に入力が必要な項目が${errors.length}件あります。該当する商品はNEの原価を更新せず、便は「要確認」として登録します。\n\n` : "") +
        "入荷済みで在庫に計上されている便のみを対象としてください。続行しますか？",
    );
    if (!ok) return;

    setReflectError(null);
    setBackfillMessage(null);
    const plan = buildCostRegistrationPayload(costResult, null, { mode: "backfill" });
    if (plan.payload.lots.length === 0 && (plan.payload.supplements?.length ?? 0) === 0) {
      setReflectError("登録できる便がありません（入庫数が0、または原価データがありません）。");
      return;
    }
    let stock;
    try {
      stock = await fetchNeStockCost(
        productHubSettings.accessToken,
        plan.payload.lots.map((lot) => lot.product_code),
      );
    } catch (err) {
      if (err instanceof NeReauthRequiredError) setNeReauthUrl(err.reauthUrl);
      setReflectError(err instanceof Error ? err.message : "NEの在庫数を取得できませんでした。");
      return;
    }

    await runCostRegistration({
      status: "updating",
      payload: { ...plan.payload, stock },
      skippedCodes: plan.skippedCodes,
      message: "",
    });

    // 便を登録したあとで、NEの原価を更新する（もっと新しい便がある商品は除く）
    try {
      const { rows, skipped } = await filterGenkaByLatest(costResult.neGenka);
      const res = await updateNeGenkaOnly(
        productHubSettings.accessToken,
        rows.map((row) => ({ syohin_code: row.productCode, genka_tnk: row.genkaTnk })),
      );
      setBackfillMessage(
        `NEの原価を${res.uploadRows}件更新しました。` +
          (skipped.length > 0 ? `（もっと新しい便が登録済みの${skipped.length}件は更新していません）` : ""),
      );
    } catch (err) {
      if (err instanceof NeReauthRequiredError) setNeReauthUrl(err.reauthUrl);
      setReflectError(
        `便の登録は終わりましたが、NEの原価の更新に失敗しました：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function updateNeByApi() {
    if (
      !result ||
      !isReflectStepPassed(reflectStatus.productDb) ||
      isReflectStepPassed(reflectStatus.ne) ||
      reflectStatus.ne === "updating"
    )
      return;
    // 前の便の原価に上乗せする行のうち、上乗せ先（前の便）が見つからないもの
    const supplementsWithoutTarget = (costResult?.supplements ?? []).filter((item) => {
      const prev = previousLots?.get(`${item.shipmentId}@@${item.productCodeLc}`);
      return previousLots !== null && !prev?.prevShipmentId;
    });
    if (supplementsWithoutTarget.length > 0) {
      const proceed = window.confirm(
        `「前の便の原価に上乗せ」にした次の商品は、前の便が登録されていないため上乗せできません。
${supplementsWithoutTarget.map((item) => item.productCode).join("、")}
このまま進めると、この分の費用はどの商品の原価にも入りません。続行しますか？`,
      );
      if (!proceed) return;
    }

    if (result.neRows.length === 0) {
      updateReflectStatus("ne", "done");
      // 入庫する商品がなく、前の便への上乗せだけがある場合
      const only = costResult ? buildCostRegistrationPayload(costResult, new Set()) : null;
      if (only && (only.payload.supplements?.length ?? 0) > 0) {
        await runCostRegistration({
          status: "updating",
          payload: { ...only.payload, lots: [], stock: [] },
          skippedCodes: [],
          message: "",
        });
      }
      return;
    }

    const costErrors = costResult?.issues.filter((issue) => issue.level === "error") ?? [];
    if (costResult && costErrors.length > 0) {
      const proceed = window.confirm(
        `原価計算に要対応が${costErrors.length}件あります。
要対応の商品はNEの原価を更新せず、便は「要確認」として登録します。
このままNEを更新しますか？`,
      );
      if (!proceed) return;
    }

    // NEへ送る内容と便の登録内容をこの時点の計算結果で固定する
    const neCodesLc = new Set(result.neRows.map((row) => row.syohin_code.toLowerCase()));
    const plan = costResult
      ? buildCostRegistrationPayload(costResult, neCodesLc)
      : null;

    setReflectError(null);
    setNeReauthUrl(null);
    updateReflectStatus("ne", "updating");
    let stockBefore: NeStockBefore[] | null = null;
    try {
      // すでにもっと新しい便が登録されている商品は、NEの原価を古い値で上書きしない
      let rowsToSend = neRowsWithGenka;
      if (costResult && costResult.neGenka.length > 0) {
        try {
          const { rows: kept } = await filterGenkaByLatest(costResult.neGenka);
          const keep = new Set(kept.map((row) => row.productCode.toLowerCase()));
          rowsToSend = neRowsWithGenka.map((row) =>
            keep.has(row.syohin_code.toLowerCase()) ? row : { ...row, genka_tnk: null },
          );
        } catch (err) {
          console.warn("cost_latest_shipments の確認に失敗したため、そのまま送ります:", err);
        }
      }
      const response = await updateNextEngineByApi(
        productHubSettings.accessToken,
        rowsToSend,
        { includeStockBefore: Boolean(plan && plan.payload.lots.length > 0) },
      );
      stockBefore = response.stockBefore ?? null;
      updateReflectStatus("ne", "done");
      setNeConnection((current) => ({
        ...current,
        status: "connected",
        message: "NE更新に成功しました。NE APIへ正常に接続できています。",
        checkedAt: new Date().toISOString(),
        reauthUrl: null,
      }));
    } catch (err) {
      updateReflectStatus("ne", "error");
      if (err instanceof NeReauthRequiredError) {
        setNeReauthUrl(err.reauthUrl);
        setNeConnection((current) => ({
          ...current,
          status: "reauth",
          message: "NE認証の有効期限が切れています。NE認証をやり直してください。",
          checkedAt: new Date().toISOString(),
          reauthUrl: err.reauthUrl,
        }));
        setReflectError(
          "NE認証の有効期限が切れています。NE認証をやり直してください。",
        );
        return;
      }
      setReflectError(
        err instanceof Error
          ? err.message
          : "NE API更新中にエラーが発生しました。",
      );
      return;
    }

    const hasSupplements = (plan?.payload.supplements?.length ?? 0) > 0;
    if (plan && (plan.payload.lots.length > 0 || hasSupplements)) {
      if (plan.payload.lots.length > 0 && !stockBefore) {
        setCostRegistration({
          status: "error",
          payload: { ...plan.payload, stock: [] },
          skippedCodes: plan.skippedCodes,
          message:
            "NE Workerが入庫前の在庫数を返しませんでした（Workerが古い可能性があります）。Workerを更新してから「再試行」すると、在庫照合なしで便を登録します。",
        });
        return;
      }
      await runCostRegistration({
        status: "updating",
        payload: { ...plan.payload, stock: stockBefore ?? [] },
        skippedCodes: plan.skippedCodes,
        message: "",
      });
    }
  }

  async function downloadNyuko() {
    if (!result || !isReflectStepPassed(reflectStatus.ne)) return;
    const blob = await makeNyukoXlsxBlob(
      result.nyukoRows,
      getEffectiveOtherRows(),
    );
    saveAs(blob, "入庫リスト.xlsx");
    updateReflectStatus("nyuko", "exported");
  }

  async function downloadZip() {
    if (!result) return;
    const blob = await makeZipBlob({
      ...result,
      otherRows: getEffectiveOtherRows(),
    });
    saveAs(blob, "入庫一括_出力.zip");
    updateReflectStatus("ne", "exported");
    updateReflectStatus("nyuko", "exported");
  }

  async function updateProductDb() {
    if (
      !result ||
      isReflectStepPassed(reflectStatus.productDb) ||
      reflectStatus.productDb === "updating"
    )
      return;
    if (result.productDbUpdateRows.length === 0) {
      updateReflectStatus("productDb", "done");
      return;
    }
    setReflectError(null);
    updateReflectStatus("productDb", "updating");
    try {
      await updateProductHubOrders(
        productHubSettings,
        result.productDbUpdateRows,
      );
      updateReflectStatus("productDb", "done");
    } catch (err) {
      updateReflectStatus("productDb", "error");
      setReflectError(
        err instanceof Error
          ? err.message
          : "商品DB更新中にエラーが発生しました。",
      );
    }
  }

  const costResult = useMemo(() => {
    if (!result?.costSources || result.costSources.length === 0) return null;
    return computeCosts(
      result.costSources,
      [
        ...result.extracted,
        // 「前の便の原価に上乗せ」にした行：入庫数には数えず、費用だけを集める
        ...(result.supplementRows ?? []).map((row) => ({ ...row, supplement: true })),
      ],
      costRules,
    );
  }, [result, costRules]);

  // 上乗せ先の候補を調べる（商品ごとの「この便より前でいちばん新しい便」）。登録が終わったら調べ直す
  const previousLotPairsKey = useMemo(() => {
    if (!costResult) return "";
    const pairs = [
      ...costResult.codes.filter((code) => code.units > 0).map((code) => [code.productCode, code.shipmentId]),
      ...costResult.supplements.map((item) => [item.productCode, item.shipmentId]),
    ].sort((a, b) => a.join("@@").localeCompare(b.join("@@")));
    return pairs.length > 0 ? JSON.stringify(pairs) : "";
  }, [costResult]);
  const costRegistrationStatus = costRegistration?.status ?? null;
  useEffect(() => {
    if (!previousLotPairsKey || !isLoggedIn || costRegistrationStatus === "updating") return;
    let cancelled = false;
    const pairs = (JSON.parse(previousLotPairsKey) as string[][]).map(([productCode, shipmentId]) => ({
      productCode,
      shipmentId,
    }));
    fetchPreviousLots(pairs)
      .then((map) => {
        if (cancelled) return;
        setPreviousLots(map);
        setPreviousLotsError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setPreviousLots(null);
        setPreviousLotsError(err instanceof Error ? err.message : "前の便を調べられませんでした。");
      });
    return () => {
      cancelled = true;
    };
  }, [previousLotPairsKey, isLoggedIn, costRegistrationStatus]);

  const neRowsWithGenka = useMemo(() => {
    if (!result) return [];
    const genkaByCode = new Map(
      (costResult?.neGenka ?? []).map((row) => [row.productCode.toLowerCase(), row.genkaTnk]),
    );
    return result.neRows.map((row) => ({
      ...row,
      genka_tnk: genkaByCode.get(row.syohin_code.toLowerCase()) ?? null,
    }));
  }, [result, costResult]);

  async function handleSaveUnitRules(
    values: Array<{ productCode: string; piecesPerUnit: number }>,
  ) {
    for (const value of values) {
      await saveUnitRule(value.productCode, value.piecesPerUnit);
    }
    await loadCostRules();
  }

  async function handleSaveMaterialRule(rule: MaterialRule) {
    await saveMaterialRule(rule);
    await loadCostRules();
  }

  const previewRows: Record<string, unknown>[] = useMemo(() => {
    if (!result) return [];
    if (activeTab === "extracted") return toExtractedPreview(result.extracted);
    if (activeTab === "other") return toOtherPreview(getEffectiveOtherRows());
    if (activeTab === "ne")
      return neRowsWithGenka.map((row) => ({
        syohin_code: row.syohin_code,
        zaiko_su: row.zaiko_su,
        kataban: row.kataban,
        genka_tnk: row.genka_tnk ?? "（変更なし）",
      }));
    if (activeTab === "productDb")
      return result.productDbUpdateRows as unknown as Record<string, unknown>[];
    return result.nyukoRows as unknown as Record<string, unknown>[];
  }, [activeTab, result, corrections, neRowsWithGenka]);

  const isProductDbComplete = isReflectStepPassed(reflectStatus.productDb);
  const isNeComplete = isReflectStepPassed(reflectStatus.ne);
  const canUpdateProductDb =
    (result?.productDbUpdateRows.length ?? 0) > 0 &&
    reflectStatus.productDb !== "updating" &&
    !isReflectStepPassed(reflectStatus.productDb);
  const canSkipProductDb =
    Boolean(result) &&
    reflectStatus.productDb !== "updating" &&
    !isReflectStepPassed(reflectStatus.productDb);
  const canOperateNe = Boolean(result) && isProductDbComplete;
  const canUpdateNe =
    canOperateNe &&
    (result?.neRows.length ?? 0) > 0 &&
    reflectStatus.ne !== "updating" &&
    !isReflectStepPassed(reflectStatus.ne);
  const canSkipNe =
    canOperateNe &&
    reflectStatus.ne !== "updating" &&
    !isReflectStepPassed(reflectStatus.ne);
  const canOperateNyuko =
    Boolean(result) && isProductDbComplete && isNeComplete;
  const canResetWork =
    Boolean(result) &&
    (reflectStatus.nyuko === "exported" || reflectStatus.nyuko === "done");

  if (configError) {
    return <ConfigErrorPanel message={configError} />;
  }

  if (authLoading) {
    return (
      <AuthShell>
        <div className="auth-copy">
          <h2>ログイン状態を確認中…</h2>
          <p>Supabase Authのセッションを確認しています。</p>
        </div>
      </AuthShell>
    );
  }

  if (!isLoggedIn) {
    return <LoginPanel />;
  }

  return (
    <main className="page-shell">
      <header className="app-header" aria-label="入庫一括">
        <div className="app-header-inner">
          <div className="app-header-brand">
            <img
              className="app-symbol"
              src={`${assetBasePath}/symbol.png`}
              alt="入庫一括"
            />
          </div>

          <div className="app-header-actions">
            <button
              className={`product-hub-toggle ${productHubReady ? "product-hub-toggle--ready" : "product-hub-toggle--unset"}`}
              type="button"
              onClick={() => {
                setIsProductHubPanelOpen((current) => !current);
                setIsNeConnectionPanelOpen(false);
                setIsSettingsPanelOpen(false);
              }}
              aria-expanded={isProductHubPanelOpen}
            >
              <span className="product-hub-toggle-dot" />
              <span className="product-hub-toggle-label">商品DB</span>
              <strong>{productHubReady ? "接続済み" : "未接続"}</strong>
            </button>
            <button
              className={`ne-connection-toggle ne-connection-toggle--${neConnection.status}`}
              type="button"
              onClick={() => {
                setIsNeConnectionPanelOpen((current) => !current);
                setIsProductHubPanelOpen(false);
                setIsSettingsPanelOpen(false);
              }}
              aria-expanded={isNeConnectionPanelOpen}
              title="NE接続状況"
            >
              <span className="ne-connection-toggle-dot" />
              <span className="product-hub-toggle-label">NE</span>
              <strong>{neConnectionLabel(neConnection.status)}</strong>
            </button>
            <button
              className={`settings-toggle ${isSettingsPanelOpen ? "is-active" : ""}`}
              type="button"
              onClick={() => {
                setIsSettingsPanelOpen((current) => !current);
                setIsProductHubPanelOpen(false);
                setIsNeConnectionPanelOpen(false);
              }}
              aria-label="設定を開く"
              aria-expanded={isSettingsPanelOpen}
              title="設定"
            >
              <GearIcon />
            </button>
            <div className="auth-user-chip" title={authEmail}>
              <span>{authEmail}</span>
              <button type="button" onClick={handleLogout}>
                ログアウト
              </button>
            </div>
          </div>

          {isProductHubPanelOpen && (
            <ProductHubSettingsPanel
              settings={productHubSettings}
              userEmail={authEmail}
            />
          )}

          {isNeConnectionPanelOpen && (
            <NeConnectionPanel
              state={neConnection}
              isTesting={isNeConnectionTesting}
              onTest={() => void runNeConnectionTest()}
            />
          )}

          {isSettingsPanelOpen && (
            <SettingsPanel theme={uiTheme} onChangeTheme={setUiTheme} />
          )}
        </div>
      </header>

      <div className="upload-run-grid">
        <section
          className={`drop-zone ${isDragging ? "is-dragging" : ""} ${selectedFileCount > 0 ? "has-files" : ""}`}
          role="button"
          tabIndex={0}
          aria-label="ラクマート配送依頼書を選択またはドロップ"
          onClick={openBulkFilePicker}
          onKeyDown={handleDropZoneKeyDown}
          onDragEnter={() => setIsDragging(true)}
          onDragOver={(event) => {
            event.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={handleDropZoneDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={bulkInputRef}
            className="drop-zone-input"
            type="file"
            multiple
            accept=".xlsx"
            onClick={(event) => event.stopPropagation()}
            onChange={handleBulkInput}
          />
          <div className="drop-zone-main">
            <div className="drop-visual" aria-hidden="true">
              <span className="drop-visual-ring" />
              <span className="drop-icon">↓</span>
            </div>
            <div className="drop-copy">
              <p className="eyebrow">UPLOAD</p>
              <h2>
                {isDragging
                  ? "ここにドロップして追加"
                  : "ラクマート配送依頼書をドロップ"}
              </h2>
            </div>
          </div>
          <div className="drop-zone-side">
            <span className="drop-selected-count">
              {selectedFileCount > 0
                ? `${selectedFileCount}ファイル選択中`
                : "未選択"}
            </span>
          </div>
        </section>

        <section
          className={`action-panel ${selectedFileCount > 0 ? "action-panel--has-selection" : ""}`}
        >
          <div className="action-panel-main">
            <p className="eyebrow">RUN</p>
            <h2>処理実行</h2>
            <div className="action-selection-status" aria-live="polite">
              <span>対象ファイル</span>
              <strong>
                {selectedFileCount > 0
                  ? `${selectedFileCount}ファイル`
                  : "ファイル未選択"}
              </strong>
            </div>

            {files.packingFiles.length > 0 && (
              <ul
                className="file-list action-file-list"
                aria-label="処理対象ファイル"
              >
                {files.packingFiles.map((file, index) => (
                  <li key={`${file.name}-${file.size}-${index}`}>
                    <div className="file-row-main">
                      <span>{file.name}</span>
                      <small>{formatFileSize(file)}</small>
                    </div>
                    <button
                      className="file-remove-button"
                      type="button"
                      onClick={() => removePackingFile(index)}
                      aria-label={`${file.name}を削除`}
                    >
                      削除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="action-buttons">
            <button
              className="secondary-button"
              type="button"
              onClick={clearAll}
              disabled={
                selectedFileCount === 0 && unknownFiles.length === 0 && !result
              }
            >
              選択中をクリア
            </button>
            <button
              className="primary-button"
              type="button"
              onClick={handleRun}
              disabled={!canRun}
            >
              {isProcessing ? "商品DB取得中…" : "処理実行"}
            </button>
          </div>
        </section>
      </div>

      {workStateNotice && (
        <section className="notice notice--good work-state-notice">
          <strong>作業状態</strong>
          <span>{workStateNotice}</span>
        </section>
      )}

      {unknownFiles.length > 0 && (
        <section className="notice notice--warn">
          <strong>未判定ファイルがあります</strong>
          <span>
            現在読み込めるのはラクマート配送依頼書の .xlsx
            のみです。商品情報CSV・オーダー状況CSVは不要です。
          </span>
          <ul className="unknown-file-list">
            {unknownFiles.map((file, index) => (
              <li key={`${file.name}-${file.size}-${index}`}>
                <span>{file.name}</span>
                <button
                  className="file-remove-button file-remove-button--light"
                  type="button"
                  onClick={() => removeUnknownFile(index)}
                >
                  削除
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!productHubReady && (
        <section className="notice notice--warn">
          <strong>商品DB連携が未設定です</strong>
          <span>
            Supabase Authでログインし、ビルド時に Supabase URL と ANON KEY
            が設定されている必要があります。
          </span>
        </section>
      )}

      {error && (
        <section className="notice notice--danger">
          <strong>エラー</strong>
          <span>{error}</span>
        </section>
      )}

      {result && (
        <ExtractedRowsEditPanel
          result={result}
          corrections={corrections}
          onChange={updateCorrection}
          onResetRow={resetCorrection}
          onDeleteRow={deleteRow}
          onSetRestored={(rowId, restored) => void setRowRestored(rowId, restored)}
          onAddManualRow={addManualRow}
          onApply={handleApplyCorrections}
          isProcessing={isProcessing}
        />
      )}

      {result && (
        <CostPanel
          cost={costResult}
          hasCostSources={Boolean(result.costSources && result.costSources.length > 0)}
          sourceErrors={result.costSourceErrors ?? []}
          rules={costRules}
          rulesLoading={costRulesLoading}
          rulesError={costRulesError}
          locked={isReflectStepPassed(reflectStatus.ne)}
          registration={costRegistration}
          onSaveUnitRules={handleSaveUnitRules}
          onSaveMaterialRule={handleSaveMaterialRule}
          onReloadRules={() => void loadCostRules()}
          onRetryRegistration={() => void retryCostRegistration()}
          previousLots={previousLots}
          previousLotsError={previousLotsError}
          busy={isProcessing}
          onSetAddToPrevious={(rowIds, value) => void setRowsAddToPrevious(rowIds, value)}
        />
      )}

      {result && (
        <section className="reflect-panel">
          <div className="section-title-row">
            <div>
              <p className="eyebrow">REFLECT</p>
              <h2>入庫反映</h2>
            </div>
            {result.costSources && result.costSources.length > 0 && (
              <label className="cost-only-toggle">
                <input
                  type="checkbox"
                  checked={costOnlyMode}
                  disabled={reflectStatus.ne === "updating" || costRegistration?.status === "updating"}
                  onChange={(event) => {
                    setCostOnlyMode(event.target.checked);
                    setBackfillMessage(null);
                  }}
                />
                過去の便を原価だけ登録
              </label>
            )}
            {canResetWork && (
              <button
                className="secondary-button reflect-reset-button"
                type="button"
                onClick={resetCompletedWork}
              >
                作業をリセット
              </button>
            )}
          </div>

          {reflectError && (
            <div className="reflect-error" role="alert">
              <span>{reflectError}</span>
              {neReauthUrl && (
                <a href={neReauthUrl} target="_blank" rel="noreferrer">
                  NE認証をやり直す
                </a>
              )}
            </div>
          )}

          {costOnlyMode ? (
            <article className="reflect-card reflect-card--active cost-only-card">
              <div className="reflect-card-head">
                <div className="reflect-step-title">
                  <span>¥</span>
                  <h3>過去の便を原価だけ登録</h3>
                </div>
                <span className={`reflect-status reflect-status--${costRegistration?.payload.mode === "backfill" ? (costRegistration.status === "done" ? "done" : costRegistration.status === "error" ? "error" : "updating") : "pending"}`}>
                  {costRegistration?.payload.mode === "backfill"
                    ? costRegistration.status === "done"
                      ? "登録済み"
                      : costRegistration.status === "error"
                        ? "エラー"
                        : "登録中"
                    : "未登録"}
                </span>
              </div>
              <strong>
                {costResult?.shipments.length ?? 0}便・{costResult?.codes.filter((c) => c.units > 0).length ?? 0}件
              </strong>
              <div className="reflect-actions">
                <button
                  type="button"
                  onClick={() => void runBackfill()}
                  disabled={
                    !costResult ||
                    costRegistration?.status === "updating" ||
                    (costRegistration?.payload.mode === "backfill" && costRegistration.status === "done")
                  }
                >
                  {costRegistration?.status === "updating" ? "登録中…" : "原価だけ登録"}
                </button>
              </div>
              <small>
                入荷済みで在庫に計上されている便を、在庫金額計算くんに原価のみ登録します。NEの在庫数・型番、商品DBのオーダーは変更しません。
                便の登録日は配送依頼書の日付とし、現在のNE在庫と照合して、出荷済みの分を古い便から差し引きます。NE在庫が便の合計より多い分は、その便より前からの在庫（旧原価在庫）として登録し、旧原価在庫の原価は最初に原価計算された便の原価に置き換えます。
                NEの原価は、より新しい便が未登録の商品のみ更新します。古い便から順に登録してください。
              </small>
              {backfillMessage && <small className="cost-only-ok">{backfillMessage}</small>}
            </article>
          ) : (
          <div className="reflect-grid reflect-grid--ordered">
            <article className="reflect-card reflect-card--active">
              <div className="reflect-card-head">
                <div className="reflect-step-title">
                  <span>1</span>
                  <h3>商品DB更新</h3>
                </div>
                <span
                  className={`reflect-status reflect-status--${reflectStatus.productDb}`}
                >
                  {reflectStatusLabel(reflectStatus.productDb)}
                </span>
              </div>
              <strong>{result.productDbUpdateRows.length}件</strong>
              <div className="reflect-actions">
                <button
                  type="button"
                  onClick={updateProductDb}
                  disabled={!canUpdateProductDb}
                >
                  {reflectStatus.productDb === "updating"
                    ? "商品DB更新中…"
                    : reflectStatus.productDb === "done"
                      ? "更新完了"
                      : reflectStatus.productDb === "skipped"
                        ? "スキップ済み"
                        : result.productDbUpdateRows.length === 0
                          ? "更新対象なし"
                          : "商品DBを更新"}
                </button>
                <button
                  className="reflect-skip-button"
                  type="button"
                  onClick={() => skipReflectStep("productDb")}
                  disabled={!canSkipProductDb}
                >
                  スキップ
                </button>
              </div>
              <small>
                入庫済みの order_memo と対応する rakumart_url
                を削除し、残りを左詰めします。
              </small>
            </article>

            <article
              className={`reflect-card ${canOperateNe ? "reflect-card--active" : "reflect-card--locked"}`}
            >
              <div className="reflect-card-head">
                <div className="reflect-step-title">
                  <span>2</span>
                  <h3>NE更新</h3>
                </div>
                <span
                  className={`reflect-status reflect-status--${reflectStatus.ne}`}
                >
                  {reflectStatusLabel(reflectStatus.ne)}
                </span>
              </div>
              <strong>{result.neRows.length}件</strong>
              <div className="reflect-actions">
                <button
                  type="button"
                  onClick={updateNeByApi}
                  disabled={!canUpdateNe}
                >
                  {reflectStatus.ne === "updating"
                    ? "NE更新中…"
                    : reflectStatus.ne === "done"
                      ? "更新完了"
                      : reflectStatus.ne === "skipped"
                        ? "スキップ済み"
                        : result.neRows.length === 0
                          ? "更新対象なし"
                          : "NEへAPI更新"}
                </button>
                <button
                  className="reflect-skip-button"
                  type="button"
                  onClick={() => skipReflectStep("ne")}
                  disabled={!canSkipNe}
                >
                  スキップ
                </button>
              </div>
              <small>
                NE商品マスタアップロードAPIへ直接送信します。CSV出力とNE画面での手動アップロードは不要です。
              </small>
              {costResult && (
                <small>
                  原価 {neRowsWithGenka.filter((row) => row.genka_tnk !== null).length}件も一緒に更新し、続けて便ごとの在庫を登録します。
                </small>
              )}
              {!canOperateNe && (
                <small>
                  商品DB更新が完了またはスキップされると操作できます。
                </small>
              )}
            </article>

            <article
              className={`reflect-card ${canOperateNyuko ? "reflect-card--active" : "reflect-card--locked"}`}
            >
              <div className="reflect-card-head">
                <div className="reflect-step-title">
                  <span>3</span>
                  <h3>入庫リスト出力</h3>
                </div>
                <span
                  className={`reflect-status reflect-status--${reflectStatus.nyuko}`}
                >
                  {reflectStatusLabel(reflectStatus.nyuko)}
                </span>
              </div>
              <strong>
                {result.nyukoRows.length + getEffectiveOtherRows().length}行
              </strong>
              <button
                type="button"
                onClick={downloadNyuko}
                disabled={!canOperateNyuko}
              >
                {reflectStatus.nyuko === "exported" ||
                reflectStatus.nyuko === "done"
                  ? "入庫リスト.xlsx 再出力"
                  : "入庫リスト.xlsx 出力"}
              </button>
              {(reflectStatus.nyuko === "exported" ||
                reflectStatus.nyuko === "done") && (
                <small>出力済みです。必要なら再出力できます。</small>
              )}
              {!canOperateNyuko && (
                <small>NE更新が完了またはスキップされると出力できます。</small>
              )}
            </article>
          </div>
          )}
        </section>
      )}

      {result && (
        <section className="preview-panel">
          <div className="section-title-row">
            <div>
              <p className="eyebrow">PREVIEW</p>
              <h2>プレビュー</h2>
            </div>
          </div>
          <div className="tab-row">
            {(
              [
                ["extracted", "抽出結果"],
                ["other", "その他"],
                ["ne", "NE更新"],
                ["productDb", "商品DB更新"],
                ["nyuko", "入庫リスト"],
              ] as const
            ).map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                className={activeTab === tab ? "active" : ""}
                onClick={() => setActiveTab(tab)}
              >
                {label}
                <span>{tabCount(result, tab)}</span>
              </button>
            ))}
          </div>
          <PreviewTable rows={previewRows} />
        </section>
      )}
    </main>
  );
}
